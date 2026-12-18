import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { Repository } from 'typeorm';
import { User, UserStatus } from '../users/entities/user.entity';
import {
  RcAuthExpiredError,
  RcCredentials,
  RcFile,
  RcRequestError,
  RcUser,
  RocketChatClient,
} from './rocketchat.client';

export type RoomType = 'cabinet' | 'project' | 'program' | 'action';

export interface ChatProfile {
  chatUserId: string;
  displayName: string;
  username: string;
}

export interface ChatRoom {
  roomId: string;
  roomName: string;
  type: RoomType;
  entityId: string | null;
}

type RcCall = Parameters<RocketChatClient['asUser']>[1];

const DEFAULT_CABINET_ROOM = 'cabinet-chat';
const USER_PAGE_SIZE = 100;

@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  /**
   * Rocket.Chat credentials per OPM user id. They never leave this process —
   * the browser authenticates to us with its OPM JWT and we attach these.
   * Promises are cached so concurrent first requests from one user provision
   * a single account and mint a single token.
   */
  private readonly sessions = new Map<string, Promise<RcCredentials>>();

  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly rc: RocketChatClient,
    private readonly configService: ConfigService,
  ) {}

  // ── Session ──────────────────────────────────────────────────────────

  /** Ensure the Rocket.Chat account exists and a server-side session is ready. */
  async startSession(user: User): Promise<ChatProfile> {
    await this.credentialsFor(user);
    return this.profile(user);
  }

  async getProfile(user: User): Promise<ChatProfile> {
    await this.ensureRcUser(user);
    return this.profile(user);
  }

  async endSession(user: User): Promise<void> {
    const session = this.sessions.get(user.id);
    if (!session) return;
    this.sessions.delete(user.id);
    try {
      await this.rc.asUser(await session, { method: 'POST', path: 'logout' });
    } catch (error) {
      // The token is forgotten on our side either way.
      this.logger.warn(`Rocket.Chat logout failed: ${error?.message}`);
    }
  }

  private profile(user: User): ChatProfile {
    return {
      chatUserId: user.rocketChatUserId as string,
      displayName: `${user.firstName} ${user.lastName}`.trim(),
      username: user.rocketChatUsername as string,
    };
  }

  private credentialsFor(user: User): Promise<RcCredentials> {
    let session = this.sessions.get(user.id);
    if (!session) {
      session = this.ensureRcUser(user).then((rcUserId) =>
        this.rc.createUserToken(rcUserId),
      );
      this.sessions.set(user.id, session);
      session.catch(() => {
        if (this.sessions.get(user.id) === session) {
          this.sessions.delete(user.id);
        }
      });
    }
    return session;
  }

  /** Run a Rocket.Chat call as this user, re-minting the token once on 401. */
  private async call<T = any>(user: User, request: RcCall): Promise<T> {
    try {
      return await this.rc.asUser<T>(await this.credentialsFor(user), request);
    } catch (error) {
      if (!(error instanceof RcAuthExpiredError)) throw error;
    }

    this.sessions.delete(user.id);
    try {
      return await this.rc.asUser<T>(await this.credentialsFor(user), request);
    } catch (error) {
      if (error instanceof RcAuthExpiredError) {
        throw new HttpException('Chat service is unavailable', 502);
      }
      throw error;
    }
  }

  // ── Account lifecycle, driven by the OPM user's own lifecycle ────────

  private get isConfigured(): boolean {
    return Boolean(this.configService.get<string>('ROCKETCHAT_URL'));
  }

  /**
   * Create the chat account as soon as the OPM user exists, so colleagues can
   * mention them before they have ever opened chat. Runs in the background
   * and never fails the caller: if Rocket.Chat is down now, the account is
   * created on the user's first chat request instead.
   */
  provisionAccount(user: User): void {
    if (!this.isConfigured || user.status !== UserStatus.ACTIVE) return;
    this.ensureRcUser(user).catch((error) =>
      this.logger.warn(
        `Chat account for ${user.id} not created yet: ${error?.message}`,
      ),
    );
  }

  /**
   * Mirror an OPM activation or deactivation onto the chat account.
   * Deactivating also ends the person's Rocket.Chat sessions. A user with no
   * chat account is left alone — there is nothing to switch off, and
   * activation creates the account lazily. Never throws: the OPM change has
   * already happened and must not be undone by a chat outage.
   */
  async setAccountActive(user: User, active: boolean): Promise<void> {
    if (!this.isConfigured) return;
    this.sessions.delete(user.id);
    try {
      const rcUserId = await this.findLinkedAccount(user, user.email);
      if (!rcUserId) return;

      // The service account is a chat user too. Switching it off would cut
      // chat for everyone.
      if (
        rcUserId === this.configService.get<string>('ROCKETCHAT_ADMIN_USER_ID')
      ) {
        this.logger.warn(
          `Not changing chat status of ${user.id}: it is the service account`,
        );
        return;
      }

      await this.rc.asAdmin({
        method: 'POST',
        path: 'users.setActiveStatus',
        body: {
          userId: rcUserId,
          activeStatus: active,
          // Let Rocket.Chat hand over rooms this person was the last owner of.
          ...(active ? {} : { confirmRelinquish: true }),
        },
      });
    } catch (error) {
      this.logger.error(
        `Chat account of ${user.id} could not be ${active ? 'activated' : 'deactivated'}: ${error?.message}`,
      );
    }
  }

  /**
   * Push a changed name or email onto the chat account. The username is left
   * alone on purpose: mentions and old messages refer to it. `previousEmail`
   * is what the account may still be filed under if it was never linked.
   * Never throws, for the same reason as setAccountActive.
   */
  async syncAccountProfile(user: User, previousEmail: string): Promise<void> {
    if (!this.isConfigured) return;
    try {
      const rcUserId = await this.findLinkedAccount(user, previousEmail);
      if (!rcUserId) return;
      await this.rc.asAdmin({
        method: 'POST',
        path: 'users.update',
        body: {
          userId: rcUserId,
          data: {
            name: `${user.firstName} ${user.lastName}`.trim(),
            email: user.email,
            verified: true,
          },
        },
      });
    } catch (error) {
      this.logger.error(
        `Chat profile of ${user.id} could not be updated: ${error?.message}`,
      );
    }
  }

  /**
   * The chat account of an OPM user, without creating one. Callers often hold
   * a user loaded without the link columns, so fall back to the stored link
   * and then to the email the account would have been created under.
   */
  private async findLinkedAccount(
    user: User,
    email: string,
  ): Promise<string | null> {
    if (user.rocketChatUserId) return user.rocketChatUserId;
    const stored = user.id
      ? await this.userRepository.findOne({
          where: { id: user.id },
          select: ['id', 'rocketChatUserId'],
        })
      : null;
    if (stored?.rocketChatUserId) return stored.rocketChatUserId;
    return (await this.findRcUserByEmail(email))?._id ?? null;
  }

  // ── Provisioning ─────────────────────────────────────────────────────

  /**
   * Link the OPM user to a Rocket.Chat account: reuse the one already holding
   * their email (accounts made by the old frontend flow), otherwise create it.
   */
  private async ensureRcUser(user: User): Promise<string> {
    if (user.rocketChatUserId && user.rocketChatUsername) {
      return user.rocketChatUserId;
    }

    let rcUser = await this.findRcUserByEmail(user.email);
    if (rcUser) {
      if (rcUser.active === false) {
        await this.rc.asAdmin({
          method: 'POST',
          path: 'users.setActiveStatus',
          body: { userId: rcUser._id, activeStatus: true },
        });
      }
    } else {
      rcUser = await this.createRcUser(user);
    }

    await this.userRepository.update(user.id, {
      rocketChatUserId: rcUser._id,
      rocketChatUsername: rcUser.username,
    });
    user.rocketChatUserId = rcUser._id;
    user.rocketChatUsername = rcUser.username;
    return rcUser._id;
  }

  /**
   * Rocket.Chat has no lookup-by-email endpoint that works on every version
   * (the `query` parameter is disabled by default on recent ones), so page
   * through the user list. This runs once per OPM user, ever.
   */
  private async findRcUserByEmail(email: string): Promise<RcUser | null> {
    const wanted = email.trim().toLowerCase();
    for (let offset = 0; ; offset += USER_PAGE_SIZE) {
      const page = await this.rc.asAdmin<{ users: RcUser[]; total: number }>({
        method: 'GET',
        path: 'users.list',
        params: { count: USER_PAGE_SIZE, offset },
      });
      const users = page.users ?? [];
      const match = users.find((candidate) =>
        candidate.emails?.some((e) => e.address?.toLowerCase() === wanted),
      );
      if (match) return match;
      if (users.length === 0 || offset + users.length >= (page.total ?? 0)) {
        return null;
      }
    }
  }

  private async createRcUser(user: User): Promise<RcUser> {
    const response = await this.rc.asAdmin<{ user: RcUser }>({
      method: 'POST',
      path: 'users.create',
      body: {
        email: user.email,
        name: `${user.firstName} ${user.lastName}`.trim(),
        username: await this.pickUsername(user.email),
        // Never used: people reach chat through OPM, not this password.
        password: `${randomBytes(24).toString('base64url')}aA1!`,
        verified: true,
        // Without this Rocket.Chat 8 creates the account deactivated: it can
        // still post, but is left out of every member list.
        active: true,
        joinDefaultChannels: false,
        requirePasswordChange: false,
        sendWelcomeEmail: false,
      },
    });
    return response.user;
  }

  /** Email local-part, reduced to what Rocket.Chat allows in a username. */
  private async pickUsername(email: string): Promise<string> {
    const base =
      email
        .split('@')[0]
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '')
        .replace(/^[._-]+|[._-]+$/g, '') || 'user';

    for (let attempt = 1; attempt <= 5; attempt++) {
      const candidate = attempt === 1 ? base : `${base}.${attempt}`;
      if (!(await this.usernameExists(candidate))) return candidate;
    }
    return `${base}.${randomBytes(3).toString('hex')}`;
  }

  private async usernameExists(username: string): Promise<boolean> {
    try {
      await this.rc.asAdmin({
        method: 'GET',
        path: 'users.info',
        params: { username },
      });
      return true;
    } catch (error) {
      if (error instanceof RcRequestError) return false;
      throw error;
    }
  }

  // ── Rooms ────────────────────────────────────────────────────────────

  /** Get-or-create the room for an entity and make sure the user is in it. */
  async openRoom(
    user: User,
    type: RoomType,
    entityId?: string,
  ): Promise<ChatRoom> {
    const roomName = this.roomName(type, entityId);
    this.assertCanAccessRoom(user, type, entityId);

    const channel =
      (await this.findChannel(roomName)) ??
      (await this.createChannel(roomName));

    await this.call(user, {
      method: 'POST',
      path: 'channels.join',
      body: { roomId: channel._id },
    });

    return {
      roomId: channel._id,
      roomName: channel.name,
      type,
      entityId: type === 'cabinet' ? null : (entityId as string),
    };
  }

  /**
   * Room-level authorisation hook. OPM does not hold project, programme or
   * action membership (that lives in PMS), so today every authenticated user
   * may open every room — the same as the old browser-direct flow. Enforce
   * the real rule here once it is agreed.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private assertCanAccessRoom(user: User, type: RoomType, entityId?: string) {
    return;
  }

  private roomName(type: RoomType, entityId?: string): string {
    if (type === 'cabinet') {
      return (
        this.configService.get<string>('ROCKETCHAT_CABINET_ROOM') ||
        DEFAULT_CABINET_ROOM
      );
    }
    if (!entityId || !/^[A-Za-z0-9_-]{1,64}$/.test(entityId)) {
      throw new BadRequestException(`Invalid ${type} id`);
    }
    return `${type}-${entityId}`;
  }

  private async findChannel(
    roomName: string,
  ): Promise<{ _id: string; name: string } | null> {
    try {
      const response = await this.rc.asAdmin({
        method: 'GET',
        path: 'channels.info',
        params: { roomName },
      });
      return response.channel;
    } catch (error) {
      if (error instanceof RcRequestError) return null;
      throw error;
    }
  }

  private async createChannel(
    roomName: string,
  ): Promise<{ _id: string; name: string }> {
    try {
      const response = await this.rc.asAdmin({
        method: 'POST',
        path: 'channels.create',
        body: { name: roomName },
      });
      return response.channel;
    } catch (error) {
      // Two people opening a new room at once: the loser finds the winner's.
      const existing =
        error instanceof RcRequestError
          ? await this.findChannel(roomName)
          : null;
      if (existing) return existing;
      throw error;
    }
  }

  // ── Messages ─────────────────────────────────────────────────────────

  async listMessages(
    user: User,
    roomId: string,
    options: { count?: number; offset?: number; since?: string },
  ) {
    if (options.since) {
      const response = await this.call(user, {
        method: 'GET',
        path: 'chat.syncMessages',
        params: { roomId, lastUpdate: options.since },
      });
      return {
        updated: (response.result?.updated ?? []).map(proxyFileLinks),
        deleted: response.result?.deleted ?? [],
      };
    }

    const response = await this.call(user, {
      method: 'GET',
      path: 'channels.messages',
      params: {
        roomId,
        count: options.count ?? 50,
        offset: options.offset ?? 0,
      },
    });
    return this.page(response, 'messages');
  }

  async postMessage(
    user: User,
    roomId: string,
    text: string,
    tmid?: string | null,
  ) {
    const response = await this.call(user, {
      method: 'POST',
      path: 'chat.postMessage',
      body: { roomId, text, ...(tmid ? { tmid } : {}) },
    });
    return proxyFileLinks(response.message);
  }

  async updateMessage(user: User, messageId: string, text: string) {
    const roomId = await this.roomOfMessage(user, messageId);
    const response = await this.call(user, {
      method: 'POST',
      path: 'chat.update',
      body: { roomId, msgId: messageId, text },
    });
    return proxyFileLinks(response.message);
  }

  async deleteMessage(user: User, messageId: string): Promise<void> {
    const roomId = await this.roomOfMessage(user, messageId);
    await this.call(user, {
      method: 'POST',
      path: 'chat.delete',
      body: { roomId, msgId: messageId },
    });
  }

  /** chat.update / chat.delete need the room id; the frontend only sends the message id. */
  private async roomOfMessage(user: User, messageId: string): Promise<string> {
    const response = await this.call(user, {
      method: 'GET',
      path: 'chat.getMessage',
      params: { msgId: messageId },
    });
    return response.message.rid;
  }

  async searchMessages(
    user: User,
    roomId: string,
    searchText: string,
    options: { count?: number; offset?: number },
  ) {
    const response = await this.call(user, {
      method: 'GET',
      path: 'chat.search',
      params: {
        roomId,
        searchText,
        count: options.count ?? 50,
        offset: options.offset ?? 0,
      },
    });
    return { messages: (response.messages ?? []).map(proxyFileLinks) };
  }

  async getThread(
    user: User,
    tmid: string,
    options: { count?: number; offset?: number },
  ) {
    const response = await this.call(user, {
      method: 'GET',
      path: 'chat.getThreadMessages',
      params: {
        tmid,
        count: options.count ?? 50,
        offset: options.offset ?? 0,
      },
    });
    return this.page(response, 'messages');
  }

  // ── Members, unread, read receipts ───────────────────────────────────

  async listMembers(
    user: User,
    roomId: string,
    options: { count?: number; offset?: number },
  ) {
    const response = await this.call(user, {
      method: 'GET',
      path: 'channels.members',
      params: {
        roomId,
        count: options.count ?? 50,
        offset: options.offset ?? 0,
      },
    });
    return this.page(response, 'members');
  }

  async getCounters(user: User, roomId: string) {
    // Rocket.Chat's own envelope flag is not part of the counters.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { success, ...counters } = await this.call(user, {
      method: 'GET',
      path: 'channels.counters',
      params: { roomId },
    });
    return counters;
  }

  async markRead(user: User, roomId: string): Promise<void> {
    await this.call(user, {
      method: 'POST',
      path: 'subscriptions.read',
      body: { rid: roomId },
    });
  }

  // ── Files and link previews ──────────────────────────────────────────

  /** Upload a file into a room and post it as a message. */
  async uploadFile(
    user: User,
    roomId: string,
    file: { buffer: Buffer; originalname: string; mimetype: string },
    options: { text?: string; tmid?: string | null },
  ) {
    const extension = file.originalname.split('.').pop()?.toLowerCase() ?? '';
    if (
      BLOCKED_UPLOAD_EXTENSIONS.has(extension) ||
      BLOCKED_UPLOAD_TYPES.has(file.mimetype)
    ) {
      throw new BadRequestException('This file type is not allowed');
    }

    const form = new FormData();
    form.append(
      'file',
      new Blob([file.buffer], { type: file.mimetype }),
      file.originalname,
    );
    const uploaded = await this.call(user, {
      method: 'POST',
      path: `rooms.media/${encodeURIComponent(roomId)}`,
      form,
    });

    const confirmed = await this.call(user, {
      method: 'POST',
      path: `rooms.mediaConfirm/${encodeURIComponent(roomId)}/${encodeURIComponent(uploaded.file._id)}`,
      body: {
        ...(options.text ? { msg: options.text } : {}),
        ...(options.tmid ? { tmid: options.tmid } : {}),
      },
    });
    return proxyFileLinks(confirmed.message);
  }

  /** The bytes of an uploaded file, if Rocket.Chat lets this user see it. */
  async downloadFile(user: User, fileId: string): Promise<RcFile> {
    return this.rc.downloadFile(await this.credentialsFor(user), fileId);
  }

  async getUrlPreview(user: User, roomId: string, url: string) {
    const response = await this.call(user, {
      method: 'GET',
      path: 'chat.getURLPreview',
      params: { roomId, url },
    });
    return response.urlPreview ?? null;
  }

  private page(response: any, key: 'messages' | 'members') {
    return {
      [key]:
        key === 'messages'
          ? (response.messages ?? []).map(proxyFileLinks)
          : (response[key] ?? []),
      count: response.count ?? 0,
      offset: response.offset ?? 0,
      total: response.total ?? 0,
    };
  }
}

/** Never relayed, whatever Rocket.Chat itself would accept. */
const BLOCKED_UPLOAD_EXTENSIONS = new Set([
  'exe',
  'dll',
  'msi',
  'bat',
  'cmd',
  'com',
  'scr',
  'ps1',
  'vbs',
  'js',
  'jar',
  'sh',
  'html',
  'htm',
  'svg',
  'php',
]);
const BLOCKED_UPLOAD_TYPES = new Set([
  'text/html',
  'image/svg+xml',
  'application/x-msdownload',
  'application/javascript',
  'text/javascript',
]);

const FILE_LINK_KEYS = [
  'title_link',
  'image_url',
  'audio_url',
  'video_url',
  'thumb_url',
];
const RC_FILE_URL = /^(?:https?:\/\/[^/]+)?\/file-upload\/([^/?#]+)/;

/**
 * Rocket.Chat puts its own /file-upload/... paths in attachments. The browser
 * cannot reach those once Rocket.Chat is behind the VPN, so point each one at
 * our file endpoint instead. Everything else in the message is left as
 * Rocket.Chat sent it.
 */
export function proxyFileLinks<T>(message: T): T {
  const attachments = (message as any)?.attachments;
  if (!Array.isArray(attachments)) return message;
  return { ...message, attachments: attachments.map(proxyAttachment) };
}

function proxyAttachment(attachment: any): any {
  if (!attachment || typeof attachment !== 'object') return attachment;
  const result = { ...attachment };
  for (const key of FILE_LINK_KEYS) {
    const match =
      typeof result[key] === 'string' ? result[key].match(RC_FILE_URL) : null;
    if (match) result[key] = `/api/chat/files/${match[1]}`;
  }
  // Quoted messages nest their own attachments.
  if (Array.isArray(result.attachments)) {
    result.attachments = result.attachments.map(proxyAttachment);
  }
  return result;
}
