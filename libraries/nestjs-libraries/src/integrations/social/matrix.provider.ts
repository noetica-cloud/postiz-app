import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import {
  BadBody,
  RefreshToken,
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import sharp from 'sharp';
import striptags from 'striptags';
import { lookup } from 'mime-types';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { MatrixDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/matrix.dto';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';

// The homeserver, the token in use and what is needed to log in again
type MatrixSession = {
  service: string;
  token: string;
  integration: Integration;
};

export class MatrixProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 1; // homeservers rate limit the messages of an account
  identifier = 'matrix';
  name = 'Matrix';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'html' as const;
  dto = MatrixDto;
  maxLength() {
    // An event is 65536 bytes at most and holds the text twice (plain and html)
    return 10000;
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('M_LIMIT_EXCEEDED')) {
      return {
        type: 'retry',
        value: 'Matrix rate limit reached, please try again later',
      };
    }

    if (body.includes('M_UNKNOWN_TOKEN') || body.includes('M_MISSING_TOKEN')) {
      return {
        type: 'refresh-token',
        value:
          'Matrix session is no longer valid, please reconnect the channel',
      };
    }

    if (body.includes('M_USER_DEACTIVATED')) {
      return {
        type: 'bad-body',
        value: 'This Matrix account is deactivated',
      };
    }

    if (body.includes('M_TOO_LARGE')) {
      return {
        type: 'bad-body',
        value:
          'The Matrix homeserver says this message or picture is too large',
      };
    }

    if (body.includes('M_FORBIDDEN')) {
      return {
        type: 'bad-body',
        value:
          'The Matrix homeserver refused it: check that the account can still post in the selected room',
      };
    }

    return undefined;
  }

  // Pictures go out as m.image messages, nothing else is sent
  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const notPicture = posts?.some((post) =>
      post?.some((item) => !this.isPicture(item?.path))
    );
    if (notPicture) {
      return 'Matrix posts can only have pictures attached';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'service',
        label: 'Homeserver URL',
        defaultValue: 'https://matrix.org',
        validation: `/^https?:\\/\\/[-a-zA-Z0-9.]+(:[0-9]{1,5})?\\/?$/`,
        type: 'text' as const,
      },
      {
        key: 'username',
        label: 'Username',
        validation: `/^\\S{1,255}$/`,
        type: 'text' as const,
      },
      {
        key: 'password',
        label: 'Password',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
      },
    ];
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    return {
      refreshToken: '',
      expiresIn: 0,
      accessToken: '',
      id: '',
      name: '',
      picture: '',
      username: '',
    };
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    return {
      url: state,
      codeVerifier: makeSecureId(10),
      state,
    };
  }

  private isPicture(path?: string) {
    return String(lookup((path || '').split('?')[0]) || '').startsWith(
      'image/'
    );
  }

  private loginBody(username: string, password: string, deviceId?: string) {
    return JSON.stringify({
      type: 'm.login.password',
      identifier: { type: 'm.id.user', user: username },
      password,
      // The same device again and not one more in the account's sessions
      ...(deviceId ? { device_id: deviceId } : {}),
      initial_device_display_name: 'Postiz',
    });
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    const service = String(body.service || '').replace(/\/+$/, '');

    // The dispatcher below refuses an internal address on every request; this
    // check also stops one from being saved as an integration. Opt-out matches
    // the dispatcher env.
    if (
      process.env.DISABLE_SSRF_PROTECTION !== 'true' &&
      !(await isSafePublicHttpsUrl(service))
    ) {
      return 'Invalid homeserver URL: must be a public HTTPS address';
    }

    try {
      const login = await fetch(service + '/_matrix/client/v3/login', {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        body: this.loginBody(body.username, body.password),
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (login.status === 429) {
        return 'The Matrix homeserver is temporarily refusing logins, please try again later';
      }

      if (login.status === 403) {
        return 'Invalid credentials';
      }

      if (login.status !== 200) {
        return 'Could not log in with a password on this Matrix homeserver';
      }

      const { access_token, device_id } = await login.json();

      const headers = { Authorization: `Bearer ${access_token}` };
      const { user_id } = await (
        await fetch(service + '/_matrix/client/v3/account/whoami', {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers,
        })
      ).json();

      if (!access_token || !user_id) {
        return 'Invalid credentials';
      }

      // The name is a plus: a profile that cannot be read does not stop the
      // connection. Its avatar is an mxc:// address, which only downloads with
      // the access token, so there is no picture Postiz could show.
      const profile = await fetch(
        service + `/_matrix/client/v3/profile/${encodeURIComponent(user_id)}`,
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers,
        }
      )
        .then((p) => p.json())
        .catch(() => ({}));

      return {
        // No refresh token here: the device is kept to log in on it again
        refreshToken: device_id || '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: access_token,
        id: user_id,
        name: profile?.displayname || user_id,
        picture: '',
        username: user_id,
      };
    } catch (e: any) {
      console.log(e?.cause?.code || e?.message);
      return 'Could not reach a Matrix homeserver at this URL';
    }
  }

  private session(accessToken: string, integration: Integration) {
    const { service } = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    return {
      service: String(service || '').replace(/\/+$/, ''),
      token: accessToken,
      integration,
    } as MatrixSession;
  }

  // What this.fetch throws holds the body of the request, which is the stored
  // password for a login and megabytes for a picture: the failure is rebuilt
  // without it before it reaches the Temporal history and the Errors table.
  private withoutBody(err: any, message?: string) {
    const json = err?.details?.[0]?.json || '{}';
    if (err instanceof RefreshToken) {
      return new RefreshToken(
        this.identifier,
        json,
        {} as BodyInit,
        message || err.message || 'Unknown Error'
      );
    }
    if (err instanceof BadBody) {
      return new BadBody(
        this.identifier,
        json,
        {} as BodyInit,
        message || err.message || 'Unknown Error'
      );
    }
    return err;
  }

  // A new access token from the stored credentials, on the device of the
  // channel so that the account does not pile up sessions.
  private async login(session: MatrixSession) {
    const { username, password } = JSON.parse(
      AuthService.fixedDecryption(session.integration.customInstanceDetails!)
    );

    try {
      const { access_token } = await (
        await this.fetch(session.service + '/_matrix/client/v3/login', {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          body: this.loginBody(
            username,
            password,
            session.integration.refreshToken || undefined
          ),
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
        })
      ).json();

      return access_token as string;
    } catch (err) {
      const json = String((err as any)?.details?.[0]?.json || '');
      if (json.includes('M_FORBIDDEN') || json.includes('M_USER_DEACTIVATED')) {
        throw new RefreshToken(
          this.identifier,
          json,
          {} as BodyInit,
          'Matrix refused the stored password, please reconnect the channel'
        );
      }
      throw this.withoutBody(err);
    }
  }

  // A call with the token kept at connect time. When the homeserver no longer
  // knows it (M_UNKNOWN_TOKEN), the call is made again after a new login.
  private async api(
    session: MatrixSession,
    path: string,
    options: RequestInit = {}
  ) {
    const call = () =>
      this.fetch(session.service + path, {
        ...options,
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        headers: {
          ...(options.headers || {}),
          Authorization: `Bearer ${session.token}`,
        },
      });

    try {
      return await call();
    } catch (err) {
      if (!(err instanceof RefreshToken)) {
        throw this.withoutBody(err);
      }
    }

    session.token = await this.login(session);

    try {
      return await call();
    } catch (err) {
      throw this.withoutBody(err);
    }
  }

  // The plain text next to the html, for the clients that show no html
  private plainText(html: string) {
    return striptags(
      html
        .replace(/<li[^>]*>/gi, '- ')
        .replace(/<br[^>]*>/gi, '\n')
        .replace(/<\/(p|li|h1|h2|h3)>/gi, '\n')
    )
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  private async sendMessage(
    session: MatrixSession,
    room: string,
    content: Record<string, any>
  ) {
    const { event_id } = await (
      await this.api(
        session,
        `/_matrix/client/v3/rooms/${encodeURIComponent(
          room
        )}/send/m.room.message/${makeSecureId(20)}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(content),
        }
      )
    ).json();

    return event_id as string;
  }

  // Uploads a picture to the media repository of the homeserver and gives the
  // content of the m.image message that shows it.
  private async imageContent(session: MatrixSession, path: string) {
    const picture = await this.readOrFetch(path);
    const filename =
      decodeURIComponent(path.split('?')[0].split('/').pop() || '') || 'image';
    const mimetype = lookup(filename) || 'application/octet-stream';
    const { width, height } = await sharp(picture)
      .metadata()
      .catch(() => ({ width: 0, height: 0 }));

    const { content_uri } = await (
      await this.api(
        session,
        `/_matrix/media/v3/upload?filename=${encodeURIComponent(filename)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': mimetype,
          },
          body: picture,
        }
      )
    ).json();

    return {
      msgtype: 'm.image',
      body: filename,
      filename,
      url: content_uri,
      info: {
        mimetype,
        size: picture.length,
        ...(width && height ? { w: width, h: height } : {}),
      },
    };
  }

  // The text, then one message per picture. Returns the ids of the events.
  private async publish(
    session: MatrixSession,
    post: PostDetails<MatrixDto>,
    relatesTo?: Record<string, any>
  ) {
    const room = post.settings?.room;
    const message = (post.message || '').trim();
    const pictures = (post.media || []).filter((m) => this.isPicture(m.path));

    if (!room) {
      throw new BadBody(
        this.identifier,
        '{}',
        {} as BodyInit,
        'Please select the Matrix room to post to'
      );
    }

    if (!message && !pictures.length) {
      throw new BadBody(
        this.identifier,
        '{}',
        {} as BodyInit,
        'A Matrix message needs a text or a picture'
      );
    }

    const relation = relatesTo ? { 'm.relates_to': relatesTo } : {};
    const events: string[] = [];

    if (message) {
      const isHtml = /<\/?[a-z][\s\S]*>/i.test(message);
      events.push(
        await this.sendMessage(session, room, {
          msgtype: 'm.text',
          body: isHtml ? this.plainText(message) : message,
          ...(isHtml
            ? { format: 'org.matrix.custom.html', formatted_body: message }
            : {}),
          ...relation,
        })
      );
    }

    for (const picture of pictures) {
      events.push(
        await this.sendMessage(session, room, {
          ...(await this.imageContent(session, picture.path)),
          ...relation,
        })
      );
    }

    return { room, events };
  }

  // matrix.to finds a room by its id through a server that is in it: the
  // homeserver of the account, the last part of its @name:server id.
  private permalink(id: string, room: string, event: string) {
    const server = id.split(':').slice(1).join(':');
    return (
      `https://matrix.to/#/${encodeURIComponent(room)}/${encodeURIComponent(
        event
      )}` + (server ? `?via=${encodeURIComponent(server)}` : '')
    );
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<MatrixDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const session = this.session(accessToken, integration);
    const { room, events } = await this.publish(session, firstPost);

    return [
      {
        id: firstPost.id,
        postId: events[0],
        releaseURL: this.permalink(id, room, events[0]),
        status: 'published',
      },
    ];
  }

  // A comment is a message in the thread of the post. Clients without threads
  // show it as a reply to the message before it (is_falling_back).
  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<MatrixDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const session = this.session(accessToken, integration);
    const { room, events } = await this.publish(session, commentPost, {
      rel_type: 'm.thread',
      event_id: postId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: lastCommentId || postId },
    });

    return [
      {
        id: commentPost.id,
        postId: events[0],
        releaseURL: this.permalink(id, room, events[0]),
        status: 'published',
      },
    ];
  }

  // The name of a room, its main alias when it has no name (a 404), or its id
  private async roomName(session: MatrixSession, room: string) {
    const state = (type: string) =>
      this.api(
        session,
        `/_matrix/client/v3/rooms/${encodeURIComponent(room)}/state/${type}`
      )
        .then((p) => p.json())
        .catch(() => ({}));

    return (
      (await state('m.room.name'))?.name ||
      (await state('m.room.canonical_alias'))?.alias ||
      room
    );
  }

  @Tool({
    description: 'List the Matrix rooms the account joined',
    dataSchema: [],
    mcp: {
      title: 'List Rooms',
      name: 'roomsList',
      description: 'List the Matrix rooms a message can be sent to',
    },
  })
  async rooms(
    accessToken: string,
    data: any,
    id: string,
    integration: Integration
  ) {
    const session = this.session(accessToken, integration);
    const { joined_rooms } = await (
      await this.api(session, '/_matrix/client/v3/joined_rooms')
    ).json();

    // A few rooms at a time: the homeserver rate limits a burst
    const list: { id: string; name: string }[] = [];
    for (let i = 0; i < (joined_rooms || []).length; i += 10) {
      list.push(
        ...(await Promise.all(
          joined_rooms.slice(i, i + 10).map(async (room: string) => ({
            id: room,
            name: await this.roomName(session, room),
          }))
        ))
      );
    }

    return list.sort((a, b) => a.name.localeCompare(b.name));
  }
}
