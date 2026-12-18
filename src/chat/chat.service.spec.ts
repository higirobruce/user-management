import { HttpException } from '@nestjs/common';
import { ChatService, proxyFileLinks } from './chat.service';
import { RcAuthExpiredError, RcRequestError } from './rocketchat.client';
import { User } from '../users/entities/user.entity';

const makeUser = (overrides: Partial<User> = {}) =>
  ({
    id: 'opm-1',
    status: 'active',
    firstName: 'Jane',
    lastName: 'Doe',
    email: 'Jane.Doe@gov.rw',
    rocketChatUserId: null,
    rocketChatUsername: null,
    ...overrides,
  }) as User;

describe('ChatService', () => {
  let rc: { asAdmin: jest.Mock; asUser: jest.Mock; createUserToken: jest.Mock };
  let repo: { update: jest.Mock; findOne: jest.Mock };
  let service: ChatService;
  /** Rocket.Chat accounts that "exist" for the fake admin API. */
  let rcUsers: any[];
  let channels: Record<string, { _id: string; name: string }>;

  beforeEach(() => {
    rcUsers = [];
    channels = {};
    rc = {
      asAdmin: jest.fn(async ({ path, params, body }) => {
        switch (path) {
          case 'users.list':
            return {
              users: rcUsers.slice(params.offset, params.offset + params.count),
              total: rcUsers.length,
            };
          case 'users.info':
            if (rcUsers.some((u) => u.username === params.username)) return {};
            throw new RcRequestError('User not found.', 400);
          case 'users.create': {
            const user = {
              _id: `rc-${body.username}`,
              username: body.username,
            };
            rcUsers.push(user);
            return { user };
          }
          case 'users.setActiveStatus':
          case 'users.update':
            return {};
          case 'channels.info':
            if (channels[params.roomName]) {
              return { channel: channels[params.roomName] };
            }
            throw new RcRequestError('not found', 400, 'error-room-not-found');
          case 'channels.create':
            channels[body.name] = { _id: `rid-${body.name}`, name: body.name };
            return { channel: channels[body.name] };
        }
        throw new Error(`unexpected admin call ${path}`);
      }),
      asUser: jest.fn(async () => ({})),
      createUserToken: jest.fn(async (userId: string) => ({
        userId,
        authToken: `token-${rc.createUserToken.mock.calls.length}`,
      })),
    };
    repo = { update: jest.fn(), findOne: jest.fn(async () => null) };
    service = new ChatService(
      repo as any,
      rc as any,
      {
        get: (key: string) =>
          ({
            ROCKETCHAT_URL: 'http://rc',
            ROCKETCHAT_ADMIN_USER_ID: 'rc-admin',
          })[key],
      } as any,
    );
  });

  const adminCalls = (path: string) =>
    rc.asAdmin.mock.calls.filter(([request]) => request.path === path);

  describe('startSession', () => {
    it('links an existing Rocket.Chat account by email, ignoring case', async () => {
      // Sits on the second page, to prove the list is paged through.
      for (let i = 0; i < 120; i++) {
        rcUsers.push({ _id: `x${i}`, username: `u${i}`, emails: [] });
      }
      rcUsers.push({
        _id: 'rc-old',
        username: 'jane.doe',
        emails: [{ address: 'jane.doe@gov.rw' }],
      });
      const user = makeUser();

      const profile = await service.startSession(user);

      expect(profile).toEqual({
        chatUserId: 'rc-old',
        displayName: 'Jane Doe',
        username: 'jane.doe',
      });
      expect(adminCalls('users.create')).toHaveLength(0);
      expect(repo.update).toHaveBeenCalledWith('opm-1', {
        rocketChatUserId: 'rc-old',
        rocketChatUsername: 'jane.doe',
      });
      expect(rc.createUserToken).toHaveBeenCalledWith('rc-old');
    });

    it('reactivates a matched account that is deactivated', async () => {
      rcUsers.push({
        _id: 'rc-old',
        username: 'jane.doe',
        active: false,
        emails: [{ address: 'jane.doe@gov.rw' }],
      });

      await service.startSession(makeUser());

      expect(adminCalls('users.setActiveStatus')[0][0].body).toEqual({
        userId: 'rc-old',
        activeStatus: true,
      });
    });

    it('creates an account when none has the email, avoiding a taken username', async () => {
      rcUsers.push({ _id: 'other', username: 'jane.doe', emails: [] });

      const profile = await service.startSession(makeUser());

      expect(profile.username).toBe('jane.doe.2');
      const body = adminCalls('users.create')[0][0].body;
      expect(body).toMatchObject({
        email: 'Jane.Doe@gov.rw',
        name: 'Jane Doe',
        username: 'jane.doe.2',
        active: true,
      });
    });

    it('skips provisioning for an already linked user', async () => {
      const user = makeUser({
        rocketChatUserId: 'rc-9',
        rocketChatUsername: 'jd',
      });

      await service.startSession(user);

      expect(rc.asAdmin).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('provisions once when two requests arrive together', async () => {
      const user = makeUser();

      await Promise.all([
        service.startSession(user),
        service.startSession(user),
      ]);

      expect(adminCalls('users.create')).toHaveLength(1);
      expect(rc.createUserToken).toHaveBeenCalledTimes(1);
    });

    it('does not cache a failed session', async () => {
      const user = makeUser({
        rocketChatUserId: 'rc-9',
        rocketChatUsername: 'jd',
      });
      rc.createUserToken.mockRejectedValueOnce(new HttpException('down', 502));

      await expect(service.startSession(user)).rejects.toThrow('down');
      await expect(service.startSession(user)).resolves.toBeDefined();
    });
  });

  describe('user calls', () => {
    const linked = () =>
      makeUser({ rocketChatUserId: 'rc-9', rocketChatUsername: 'jd' });

    it('reuses one token across calls', async () => {
      const user = linked();
      await service.markRead(user, 'room1');
      await service.markRead(user, 'room1');
      expect(rc.createUserToken).toHaveBeenCalledTimes(1);
    });

    it('mints a new token and retries once when Rocket.Chat rejects it', async () => {
      rc.asUser
        .mockRejectedValueOnce(new RcAuthExpiredError())
        .mockResolvedValueOnce({ message: { _id: 'm1' } });

      const message = await service.postMessage(linked(), 'room1', 'hi');

      expect(message).toEqual({ _id: 'm1' });
      expect(rc.createUserToken).toHaveBeenCalledTimes(2);
      expect(rc.asUser.mock.calls[1][0].authToken).toBe('token-2');
    });

    it('gives up with a 502, not a 401, if the fresh token is rejected too', async () => {
      rc.asUser.mockRejectedValue(new RcAuthExpiredError());

      await expect(
        service.postMessage(linked(), 'room1', 'hi'),
      ).rejects.toMatchObject({ status: 502 });
      expect(rc.asUser).toHaveBeenCalledTimes(2);
    });

    it('looks up the room before editing a message', async () => {
      rc.asUser.mockImplementation(async (_creds, { path }) =>
        path === 'chat.getMessage'
          ? { message: { rid: 'room7' } }
          : { message: { _id: 'm1', msg: 'new' } },
      );

      await service.updateMessage(linked(), 'm1', 'new');

      expect(rc.asUser.mock.calls[1][1]).toEqual({
        method: 'POST',
        path: 'chat.update',
        body: { roomId: 'room7', msgId: 'm1', text: 'new' },
      });
    });

    it('uses chat.syncMessages when polling with since', async () => {
      rc.asUser.mockResolvedValue({ result: { updated: [{ _id: 'm2' }] } });

      const result = await service.listMessages(linked(), 'room1', {
        since: '2026-12-07T10:00:00.000Z',
      });

      expect(result).toEqual({ updated: [{ _id: 'm2' }], deleted: [] });
      expect(rc.asUser.mock.calls[0][1].path).toBe('chat.syncMessages');
    });
  });

  describe('openRoom', () => {
    const linked = () =>
      makeUser({ rocketChatUserId: 'rc-9', rocketChatUsername: 'jd' });

    it('creates a missing room and joins the user', async () => {
      const room = await service.openRoom(linked(), 'project', '42');

      expect(room).toEqual({
        roomId: 'rid-project-42',
        roomName: 'project-42',
        type: 'project',
        entityId: '42',
      });
      expect(rc.asUser.mock.calls[0][1]).toEqual({
        method: 'POST',
        path: 'channels.join',
        body: { roomId: 'rid-project-42' },
      });
    });

    it('reuses an existing room', async () => {
      channels['cabinet-chat'] = { _id: 'cab', name: 'cabinet-chat' };

      const room = await service.openRoom(linked(), 'cabinet');

      expect(room).toMatchObject({ roomId: 'cab', entityId: null });
      expect(adminCalls('channels.create')).toHaveLength(0);
    });

    it('rejects ids that would not be a safe room name', async () => {
      await expect(
        service.openRoom(linked(), 'project', '42 ; drop'),
      ).rejects.toMatchObject({ status: 400 });
      expect(rc.asAdmin).not.toHaveBeenCalled();
    });
  });
  describe('files', () => {
    const linked = () =>
      makeUser({ rocketChatUserId: 'rc-9', rocketChatUsername: 'jd' });
    const pdf = {
      buffer: Buffer.from('%PDF'),
      originalname: 'report.pdf',
      mimetype: 'application/pdf',
    };

    it('uploads, confirms with the text, and returns proxied links', async () => {
      rc.asUser.mockImplementation(async (_creds, { path }) =>
        path.startsWith('rooms.media/')
          ? { file: { _id: 'f1' } }
          : {
              message: {
                _id: 'm1',
                attachments: [{ title_link: '/file-upload/f1/report.pdf' }],
              },
            },
      );

      const message = await service.uploadFile(linked(), 'room1', pdf, {
        text: 'see attached',
      });

      expect(rc.asUser.mock.calls[0][1].path).toBe('rooms.media/room1');
      expect(rc.asUser.mock.calls[0][1].form.get('file').name).toBe(
        'report.pdf',
      );
      expect(rc.asUser.mock.calls[1][1]).toEqual({
        method: 'POST',
        path: 'rooms.mediaConfirm/room1/f1',
        body: { msg: 'see attached' },
      });
      expect(message.attachments[0].title_link).toBe('/api/chat/files/f1');
    });

    it('refuses executable and HTML uploads before calling Rocket.Chat', async () => {
      for (const file of [
        { ...pdf, originalname: 'setup.EXE' },
        { ...pdf, originalname: 'page', mimetype: 'text/html' },
      ]) {
        await expect(
          service.uploadFile(linked(), 'room1', file, {}),
        ).rejects.toMatchObject({ status: 400 });
      }
      expect(rc.asUser).not.toHaveBeenCalled();
    });
  });

  describe('proxyFileLinks', () => {
    it('rewrites Rocket.Chat file URLs, including absolute and nested ones', () => {
      const message = proxyFileLinks({
        _id: 'm1',
        msg: 'hi',
        attachments: [
          {
            title_link: '/file-upload/abc/My%20File.pdf',
            image_url:
              'https://testchat.gor-dashboard.gov.rw/file-upload/img1/a.png?x=1',
            author_link: 'https://example.com/file-upload/keep',
            attachments: [{ image_url: '/file-upload/deep/b.png' }],
          },
        ],
      });

      expect(message.attachments[0]).toEqual({
        title_link: '/api/chat/files/abc',
        image_url: '/api/chat/files/img1',
        author_link: 'https://example.com/file-upload/keep',
        attachments: [{ image_url: '/api/chat/files/deep' }],
      });
      expect(message.msg).toBe('hi');
    });

    it('leaves messages without attachments and external links alone', () => {
      const plain = { _id: 'm2', msg: 'x' };
      expect(proxyFileLinks(plain)).toBe(plain);
      expect(
        proxyFileLinks({ attachments: [{ image_url: 'https://a.b/c.png' }] }),
      ).toEqual({ attachments: [{ image_url: 'https://a.b/c.png' }] });
    });
  });
  describe('account lifecycle', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    it('creates the chat account in the background for a new active user', async () => {
      service.provisionAccount(makeUser());
      await flush();
      expect(adminCalls('users.create')).toHaveLength(1);
      expect(rc.createUserToken).not.toHaveBeenCalled();
    });

    it('does not create one for a user created inactive', async () => {
      service.provisionAccount(makeUser({ status: 'inactive' as any }));
      await flush();
      expect(rc.asAdmin).not.toHaveBeenCalled();
    });

    it('swallows a Rocket.Chat outage during background creation', async () => {
      rc.asAdmin.mockRejectedValue(new HttpException('down', 502));
      expect(() => service.provisionAccount(makeUser())).not.toThrow();
      await flush();
    });

    it('deactivates the linked account and forgets its session', async () => {
      const user = makeUser({
        rocketChatUserId: 'rc-9',
        rocketChatUsername: 'jd',
      });
      await service.startSession(user);

      await service.setAccountActive(user, false);

      expect(adminCalls('users.setActiveStatus')[0][0].body).toEqual({
        userId: 'rc-9',
        activeStatus: false,
        confirmRelinquish: true,
      });
      await service.startSession(user);
      expect(rc.createUserToken).toHaveBeenCalledTimes(2);
    });

    it('finds the account by email when the link was not loaded', async () => {
      rcUsers.push({
        _id: 'rc-old',
        username: 'jane.doe',
        emails: [{ address: 'jane.doe@gov.rw' }],
      });

      await service.setAccountActive(makeUser(), true);

      expect(adminCalls('users.setActiveStatus')[0][0].body).toEqual({
        userId: 'rc-old',
        activeStatus: true,
      });
    });

    it('does nothing for a user who has no chat account', async () => {
      await service.setAccountActive(makeUser(), false);
      expect(adminCalls('users.setActiveStatus')).toHaveLength(0);
      expect(adminCalls('users.create')).toHaveLength(0);
    });

    it('never deactivates the service account', async () => {
      await service.setAccountActive(
        makeUser({ rocketChatUserId: 'rc-admin', rocketChatUsername: 'svc' }),
        false,
      );
      expect(adminCalls('users.setActiveStatus')).toHaveLength(0);
    });

    it('does not throw when Rocket.Chat is down', async () => {
      rc.asAdmin.mockRejectedValue(new HttpException('down', 502));
      await expect(
        service.setAccountActive(
          makeUser({ rocketChatUserId: 'rc-9', rocketChatUsername: 'jd' }),
          false,
        ),
      ).resolves.toBeUndefined();
    });
  });
  describe('syncAccountProfile', () => {
    it('updates name and email using the stored link, keeping the username', async () => {
      repo.findOne.mockResolvedValue({ id: 'opm-1', rocketChatUserId: 'rc-9' });

      await service.syncAccountProfile(
        makeUser({ lastName: 'Smith', email: 'jane.smith@gov.rw' }),
        'jane.doe@gov.rw',
      );

      expect(adminCalls('users.update')[0][0].body).toEqual({
        userId: 'rc-9',
        data: {
          name: 'Jane Smith',
          email: 'jane.smith@gov.rw',
          verified: true,
        },
      });
      expect(adminCalls('users.list')).toHaveLength(0);
    });

    it('finds a never-linked account under the previous email', async () => {
      rcUsers.push({
        _id: 'rc-old',
        username: 'jane.doe',
        emails: [{ address: 'jane.doe@gov.rw' }],
      });

      await service.syncAccountProfile(
        makeUser({ email: 'jane.smith@gov.rw' }),
        'jane.doe@gov.rw',
      );

      expect(adminCalls('users.update')[0][0].body.userId).toBe('rc-old');
    });

    it('does nothing without a chat account, and survives an outage', async () => {
      await service.syncAccountProfile(makeUser(), 'jane.doe@gov.rw');
      expect(adminCalls('users.update')).toHaveLength(0);

      rc.asAdmin.mockRejectedValue(new HttpException('down', 502));
      await expect(
        service.syncAccountProfile(
          makeUser({ rocketChatUserId: 'rc-9' }),
          'jane.doe@gov.rw',
        ),
      ).resolves.toBeUndefined();
    });
  });
});
