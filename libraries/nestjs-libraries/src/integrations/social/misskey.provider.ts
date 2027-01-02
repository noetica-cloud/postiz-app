import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import {
  SocialAbstract,
  ValidityMedia,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { MisskeyDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/misskey.dto';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import FormDataUpload from 'form-data';
import { PassThrough, Readable } from 'stream';

export class MisskeyProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Misskey limits are per user and per instance
  identifier = 'misskey';
  name = 'Misskey';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  maxLength() {
    return 3000;
  }
  dto = MisskeyDto;

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('RATE_LIMIT_EXCEEDED')) {
      return {
        type: 'retry',
        value: 'Misskey rate limit reached, please try again later',
      };
    }

    if (
      body.includes('CREDENTIAL_REQUIRED') ||
      body.includes('AUTHENTICATION_FAILED')
    ) {
      return {
        type: 'refresh-token',
        value:
          'The Misskey access token is no longer valid, please reconnect the channel',
      };
    }

    if (body.includes('PERMISSION_DENIED')) {
      return {
        type: 'bad-body',
        value:
          'The Misskey access token is not allowed to do this, create one that can write notes and use the drive, then reconnect the channel',
      };
    }

    if (
      body.includes('YOUR_ACCOUNT_SUSPENDED') ||
      body.includes('YOUR_ACCOUNT_MOVED')
    ) {
      return {
        type: 'bad-body',
        value: 'This account is suspended or moved on the Misskey instance',
      };
    }

    if (body.includes('CONTAINS_PROHIBITED_WORDS')) {
      return {
        type: 'bad-body',
        value: 'The Misskey instance refuses some words of this note',
      };
    }

    if (body.includes('CONTAINS_TOO_MANY_MENTIONS')) {
      return {
        type: 'bad-body',
        value: 'This note mentions too many accounts for the Misskey instance',
      };
    }

    if (
      body.includes('NO_SUCH_REPLY_TARGET') ||
      body.includes('CANNOT_REPLY_TO')
    ) {
      return {
        type: 'bad-body',
        value: 'The Misskey note to reply to was deleted or cannot be replied',
      };
    }

    if (body.includes('MAX_FILE_SIZE_EXCEEDED')) {
      return {
        type: 'bad-body',
        value: 'The media is larger than the Misskey instance accepts',
      };
    }

    if (body.includes('UNALLOWED_FILE_TYPE')) {
      return {
        type: 'bad-body',
        value: 'The Misskey instance does not accept this type of media',
      };
    }

    if (body.includes('NO_FREE_SPACE')) {
      return {
        type: 'bad-body',
        value: 'The drive of this Misskey account is full',
      };
    }

    if (body.includes('INAPPROPRIATE')) {
      return {
        type: 'bad-body',
        value: 'The Misskey instance considers the media inappropriate',
      };
    }

    // The length of the text is part of the parameters Misskey validates
    if (body.includes('INVALID_PARAM')) {
      return {
        type: 'bad-body',
        value:
          'The Misskey instance refused the note, it may be longer than the instance allows',
      };
    }

    return undefined;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    if (posts?.some((p) => (p?.length ?? 0) > 16)) {
      return 'There can be maximum 16 files in a note.';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'instance',
        label: 'Instance URL',
        defaultValue: 'https://misskey.io',
        validation: `/^https:\\/\\/(www\\.)?[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,6}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)$/`,
        type: 'text' as const,
      },
      {
        key: 'token',
        label: 'Access token (Settings > API)',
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

  private instanceUrl(instance: string) {
    return String(instance || '')
      .trim()
      .replace(/\/+$/, '');
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    const instance = this.instanceUrl(body.instance);

    // The instance URL is user-supplied: every request to it goes through the
    // SSRF-safe dispatcher, and this check also stops an internal address from
    // being saved as an integration. Opt-out matches the dispatcher env.
    if (
      process.env.DISABLE_SSRF_PROTECTION !== 'true' &&
      !(await isSafePublicHttpsUrl(instance))
    ) {
      return 'Invalid instance URL: must be a public HTTPS address';
    }

    try {
      const load = await fetch(instance + '/api/i', {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        body: JSON.stringify({}),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${body.token}`,
          'Content-Type': 'application/json',
        },
      });

      if (load.status !== 200) {
        return 'Invalid credentials';
      }

      const user = await load.json();
      if (!user?.id) {
        return 'Invalid credentials';
      }

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: body.token,
        id: String(user.id),
        name: user.name || user.username || '',
        picture: user.avatarUrl || '',
        username: user.username || '',
      };
    } catch (e) {
      return 'Invalid credentials';
    }
  }

  private getInstance(integration: Integration) {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    return this.instanceUrl(body.instance);
  }

  private async uploadFile(
    instance: string,
    fileUrl: string,
    accessToken: string,
    alt?: string
  ) {
    // The file is streamed straight from storage into the drive upload request
    // instead of being buffered in memory, the way Mastodon does. The whole
    // request is rebuilt per attempt by runStreamedUpload since a consumed
    // stream can't be replayed.
    const media = await this.runStreamedUpload<{ id: string }>(async () => {
      const fileResponse = await fetch(fileUrl, {
        // identity encoding so content-length matches the streamed bytes
        headers: { 'accept-encoding': 'identity' },
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
      });
      if (!fileResponse.ok || !fileResponse.body) {
        throw new Error(`Failed to fetch media: ${fileResponse.statusText}`);
      }
      const contentLength = Number(
        fileResponse.headers.get('content-length') || 0
      );

      // The fields come before the file so the instance reads them whatever
      // its multipart parser does with what follows the file
      const form = new FormDataUpload();
      if (alt) {
        form.append('comment', alt.slice(0, 512));
      }
      form.append('file', Readable.fromWeb(fileResponse.body as any), {
        filename: fileUrl.split('/').pop()?.split('?')[0] || 'file',
        ...(contentLength ? { knownLength: contentLength } : {}),
      });

      const mediaResponse = await fetch(`${instance}/api/drive/files/create`, {
        method: 'POST',
        headers: {
          ...form.getHeaders(),
          ...(contentLength
            ? { 'Content-Length': String(form.getLengthSync()) }
            : {}),
          Authorization: `Bearer ${accessToken}`,
        },
        // form-data is an old-style stream undici can't consume directly;
        // piping through a PassThrough turns it into a proper Readable.
        body: form.pipe(new PassThrough()),
        // Required by undici when streaming a request body.
        duplex: 'half',
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
      } as any);

      if (mediaResponse.status !== 200) {
        throw {
          response: {
            status: mediaResponse.status,
            data: await mediaResponse.text().catch(() => '{}'),
          },
        };
      }

      return (await mediaResponse.json()) as { id: string };
    }, this.identifier);

    return media.id;
  }

  private async createNote(
    instance: string,
    accessToken: string,
    details: PostDetails<MisskeyDto>,
    replyId?: string
  ): Promise<PostResponse> {
    const fileIds: string[] = [];
    for (const media of details.media || []) {
      fileIds.push(
        await this.uploadFile(instance, media.path, accessToken, media.alt)
      );
    }

    // The token travels in the header, never in the body, so a failure that
    // keeps the request body carries no credential
    const { createdNote } = await (
      await this.fetch(
        instance + '/api/notes/create',
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          body: JSON.stringify({
            visibility: details.settings?.visibility || 'public',
            ...(details.message ? { text: details.message } : {}),
            ...(fileIds.length ? { fileIds } : {}),
            ...(replyId ? { replyId } : {}),
          }),
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
        },
        this.identifier
      )
    ).json();

    return {
      id: details.id,
      postId: String(createdNote.id),
      releaseURL: `${instance}/notes/${createdNote.id}`,
      status: 'published',
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<MisskeyDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    return [
      await this.createNote(
        this.getInstance(integration),
        accessToken,
        firstPost
      ),
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<MisskeyDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    return [
      await this.createNote(
        this.getInstance(integration),
        accessToken,
        commentPost,
        lastCommentId || postId
      ),
    ];
  }
}
