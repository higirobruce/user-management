import { HttpService } from '@nestjs/axios';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';

export interface RcCredentials {
  userId: string;
  authToken: string;
}

export interface RcUser {
  _id: string;
  username: string;
  name?: string;
  active?: boolean;
  emails?: { address: string; verified?: boolean }[];
}

interface RcRequest {
  method: 'GET' | 'POST';
  /** Path after /api/v1/, e.g. "channels.info". */
  path: string;
  params?: Record<string, any>;
  body?: Record<string, any>;
  /** Multipart body, used instead of `body` for uploads. */
  form?: FormData;
}

export interface RcFile {
  buffer: Buffer;
  contentType: string;
  fileName: string | null;
}

/**
 * Thin wrapper over Rocket.Chat's REST API. Knows how to authenticate (as
 * the admin service account or as an end user) and how to translate upstream
 * failures — nothing about OPM users or rooms lives here.
 */
@Injectable()
export class RocketChatClient {
  private readonly logger = new Logger(RocketChatClient.name);

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  private get baseUrl(): string {
    return (this.configService.get<string>('ROCKETCHAT_URL') ?? '').replace(
      /\/+$/,
      '',
    );
  }

  private get adminCredentials(): RcCredentials {
    return {
      userId: this.configService.get<string>('ROCKETCHAT_ADMIN_USER_ID') ?? '',
      authToken: this.configService.get<string>('ROCKETCHAT_ADMIN_TOKEN') ?? '',
    };
  }

  /** Call Rocket.Chat as the admin service account. */
  asAdmin<T = any>(request: RcRequest): Promise<T> {
    return this.request<T>(request, this.adminCredentials, true);
  }

  /** Call Rocket.Chat as an end user. Throws RcAuthExpiredError on a 401. */
  asUser<T = any>(credentials: RcCredentials, request: RcRequest): Promise<T> {
    return this.request<T>(request, credentials, false);
  }

  /** Mint a login token for a user. Needs CREATE_TOKENS_FOR_USERS_SECRET on RC. */
  async createUserToken(rcUserId: string): Promise<RcCredentials> {
    const response = await this.asAdmin<{ data: RcCredentials }>({
      method: 'POST',
      path: 'users.createToken',
      body: {
        userId: rcUserId,
        secret:
          this.configService.get<string>('ROCKETCHAT_CREATE_TOKEN_SECRET') ??
          '',
      },
    });
    return {
      userId: response.data.userId,
      authToken: response.data.authToken,
    };
  }

  /**
   * Fetch an uploaded file's bytes as the given user, so Rocket.Chat applies
   * its own access check. Auth goes in the cookie only: when uploads live in
   * object storage Rocket.Chat answers with a redirect to it, and cookies are
   * dropped on a cross-host redirect where custom headers would be forwarded.
   */
  async downloadFile(
    credentials: RcCredentials,
    fileId: string,
  ): Promise<RcFile> {
    this.assertConfigured();
    try {
      const response$ = this.httpService.get(
        `${this.baseUrl}/file-upload/${encodeURIComponent(fileId)}/file`,
        {
          responseType: 'arraybuffer',
          maxRedirects: 3,
          headers: {
            Cookie: `rc_uid=${credentials.userId}; rc_token=${credentials.authToken}`,
          },
        },
      );
      const response = await firstValueFrom(response$);
      const disposition = response.headers?.['content-disposition']?.toString();
      return {
        buffer: Buffer.from(response.data),
        contentType:
          response.headers?.['content-type']?.toString() ??
          'application/octet-stream',
        fileName: fileNameFromDisposition(disposition),
      };
    } catch (error) {
      // Rocket.Chat answers 403 here both for "not your file" and for a dead
      // token, so there is nothing to retry on — report it as it is.
      if ([403, 404].includes(error?.response?.status)) {
        throw new RcRequestError('File not found', 404);
      }
      this.fail(error, `GET file-upload/${fileId}`, true);
    }
  }

  private assertConfigured() {
    if (!this.baseUrl) {
      throw new HttpException('Chat is not configured on this server', 503);
    }
  }

  private async request<T>(
    { method, path, params, body, form }: RcRequest,
    credentials: RcCredentials,
    isAdmin: boolean,
  ): Promise<T> {
    this.assertConfigured();
    try {
      const response$ = this.httpService.request<T>({
        method,
        url: `${this.baseUrl}/api/v1/${path}`,
        params,
        data: form ?? body,
        headers: {
          'X-Auth-Token': credentials.authToken,
          'X-User-Id': credentials.userId,
        },
        ...(form
          ? { maxBodyLength: Infinity, maxContentLength: Infinity }
          : {}),
      });
      const { data } = await firstValueFrom(response$);
      return data;
    } catch (error) {
      this.fail(error, `${method} ${path}`, isAdmin);
    }
  }

  /** Translate an upstream failure into what our caller should see. */
  private fail(error: any, label: string, isAdmin: boolean): never {
    const status: number | undefined = error?.response?.status;
    const upstream = error?.response?.data;
    const message: string =
      upstream?.error ?? upstream?.message ?? error?.message ?? 'unknown';

    // A user token can be revoked on the Rocket.Chat side at any time.
    // Signal it so the caller can mint a fresh one and retry.
    if (status === 401 && !isAdmin) {
      throw new RcAuthExpiredError();
    }

    // A 4xx is Rocket.Chat answering a question ("no such room", "not
    // allowed") and is often expected; only real outages are errors.
    const line = `Rocket.Chat ${label} failed (${status ?? 'no response'}): ${message}`;
    if (status && status < 500 && status !== 401) this.logger.debug(line);
    else this.logger.error(line);

    // No response, a 5xx, or the service account itself being rejected are
    // all server-side problems. Returning 401 here would make the SPA's
    // auth interceptor log the user out of OPM, so those become 502.
    if (
      !status ||
      status >= 500 ||
      status === 401 ||
      (isAdmin && status === 403)
    ) {
      throw new HttpException('Chat service is unavailable', 502);
    }

    throw new RcRequestError(message, status, upstream?.errorType);
  }
}

function fileNameFromDisposition(disposition?: string): string | null {
  if (!disposition) return null;
  const extended = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const plain = disposition.match(/filename="?([^";]+)"?/i);
  const raw = extended?.[1] ?? plain?.[1];
  if (!raw) return null;
  // Rocket.Chat percent-encodes the name even in the plain `filename=` form.
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** The user's Rocket.Chat token was rejected; mint a new one and retry. */
export class RcAuthExpiredError extends Error {
  constructor() {
    super('Rocket.Chat rejected the user token');
  }
}

/** A 4xx from Rocket.Chat, kept as an HttpException so it reaches the client. */
export class RcRequestError extends HttpException {
  constructor(
    message: string,
    status: number,
    readonly errorType?: string,
  ) {
    super(message, status);
  }
}
