import {
  AnalyticsData,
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
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import FormDataUpload from 'form-data';
import { PassThrough, Readable } from 'stream';

export class PixelfedProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Pixelfed instances are often small servers
  identifier = 'pixelfed';
  name = 'Pixelfed';
  toolTip =
    'Create a personal access token with the read and write scopes in your Pixelfed instance: Settings > Applications.';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  maxLength() {
    return 500;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('Unauthenticated')) {
      return {
        type: 'refresh-token',
        value:
          'The Pixelfed access token is no longer valid, please reconnect the channel',
      };
    }

    if (body.includes('Empty statuses are not allowed')) {
      return {
        type: 'bad-body',
        value: 'Pixelfed posts require at least one picture or video',
      };
    }

    if (body.includes('Account size limit reached')) {
      return {
        type: 'bad-body',
        value: 'The storage limit of this Pixelfed account has been reached',
      };
    }

    if (body.includes('file field must be a file of type')) {
      return {
        type: 'bad-body',
        value: 'This Pixelfed instance does not accept this type of media',
      };
    }

    if (body.includes('file field must not be greater than')) {
      return {
        type: 'bad-body',
        value: 'The media is too large for this Pixelfed instance',
      };
    }

    if (body.includes('media ids field must not have more than')) {
      return {
        type: 'bad-body',
        value: 'Too many media for a post on this Pixelfed instance',
      };
    }

    if (body.includes('status field must not be greater than')) {
      return {
        type: 'bad-body',
        value: 'The caption is too long for this Pixelfed instance',
      };
    }

    if (body.includes('Comments have been disabled on this post')) {
      return {
        type: 'bad-body',
        value: 'Comments are disabled on this Pixelfed post',
      };
    }

    if (status === 403) {
      return {
        type: 'bad-body',
        value:
          'Pixelfed refused the request, check that the access token has the read and write scopes',
      };
    }

    return undefined;
  }

  override async checkValidity(
    posts: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstPost] = posts ?? [];
    if ((firstPost?.length ?? 0) === 0) {
      return 'Pixelfed posts require at least one picture or video';
    }
    return true;
  }

  async customFields() {
    return [
      {
        key: 'service',
        label: 'Instance URL',
        defaultValue: 'https://pixelfed.social',
        validation: `/^https:\\/\\/[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,6}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)$/`,
        type: 'text' as const,
      },
      {
        key: 'token',
        label: 'Personal access token',
        validation: `/^.{10,}$/`,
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

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());

    // Every request to the instance goes through the SSRF-safe dispatcher;
    // this check also stops an internal address from being saved as an
    // integration. Opt-out matches the dispatcher env.
    if (
      process.env.DISABLE_SSRF_PROTECTION !== 'true' &&
      !(await isSafePublicHttpsUrl(body.service))
    ) {
      return 'Invalid instance URL: must be a public HTTPS address';
    }

    try {
      const load = await fetch(
        `${this.instanceUrl(body.service)}/api/v1/accounts/verify_credentials`,
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${body.token}`,
          },
        }
      );

      if (load.status !== 200) {
        return 'Invalid credentials';
      }

      const user = await load.json();
      if (!user?.id) {
        return 'Invalid credentials';
      }

      return {
        refreshToken: 'null',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: body.token,
        id: String(user.id),
        name: user.display_name || user.username || user.acct || '',
        picture: user?.avatar || '',
        username: user.username || '',
      };
    } catch (e) {
      return 'Invalid credentials';
    }
  }

  // The address typed at connect, without a trailing slash or a path.
  private instanceUrl(service: string) {
    return new URL(service).origin;
  }

  // The instance saved encrypted at connection time, next to the token.
  private getService(integration: Integration) {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    return this.instanceUrl(body.service);
  }

  private async uploadFile(
    service: string,
    fileUrl: string,
    accessToken: string,
    alt?: string
  ) {
    // Same as Mastodon: the file is streamed straight from storage into the
    // upload request instead of being buffered in memory, both requests keep
    // the SSRF-safe dispatcher, and the whole request is rebuilt per attempt
    // by runStreamedUpload since a consumed stream can't be replayed.
    const upload = async (version: 'v1' | 'v2') => {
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

      const form = new FormDataUpload();
      form.append('file', Readable.fromWeb(fileResponse.body as any), {
        filename: fileUrl.split('/').pop()?.split('?')[0] || 'file',
        ...(contentLength ? { knownLength: contentLength } : {}),
      });
      if (alt) {
        form.append('description', alt);
      }

      const mediaResponse = await fetch(`${service}/api/${version}/media`, {
        method: 'POST',
        headers: {
          ...form.getHeaders(),
          ...(contentLength
            ? { 'Content-Length': String(form.getLengthSync()) }
            : {}),
          Accept: 'application/json',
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

      if (
        mediaResponse.status !== 200 &&
        mediaResponse.status !== 201 &&
        mediaResponse.status !== 202
      ) {
        throw {
          response: {
            status: mediaResponse.status,
            data: await mediaResponse.text().catch(() => '{}'),
          },
        };
      }

      return (await mediaResponse.json()) as { id: string };
    };

    // v2 answers 202 and optimizes the media in the background; Pixelfed
    // attaches it to a status right away, so there is nothing to wait for.
    // v1 stays as a fallback for instances without v2, except on a rate
    // limit, which runStreamedUpload retries after a wait.
    const media = await this.runStreamedUpload<{ id: string }>(async () => {
      try {
        return await upload('v2');
      } catch (err: any) {
        if (!err?.response || err.response.status !== 404) {
          throw err;
        }
        return upload('v1');
      }
    }, this.identifier);

    return media.id;
  }

  private async createStatus(
    service: string,
    accessToken: string,
    post: PostDetails,
    replyToId?: string
  ) {
    const mediaIds: string[] = [];
    for (const media of post?.media || []) {
      mediaIds.push(
        await this.uploadFile(service, media.path, accessToken, media.alt)
      );
    }

    const form = new FormData();
    form.append('status', post.message);
    form.append('visibility', 'public');
    if (replyToId) {
      form.append('in_reply_to_id', replyToId);
    }
    for (const mediaId of mediaIds) {
      form.append('media_ids[]', mediaId);
    }

    const status = await (
      await this.fetch(`${service}/api/v1/statuses`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: form,
      })
    ).json();

    return {
      id: post.id,
      postId: String(status.id),
      releaseURL: status.url || `${service}/i/web/post/${status.id}`,
      status: 'completed',
    };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;

    return [
      await this.createStatus(
        this.getService(integration),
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
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;

    return [
      await this.createStatus(
        this.getService(integration),
        accessToken,
        commentPost,
        lastCommentId || postId
      ),
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    date: number,
    integration?: Integration
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    if (!integration?.customInstanceDetails) {
      return [];
    }

    try {
      const status = await (
        await this.fetch(
          `${this.getService(integration)}/api/v1/statuses/${postId}`,
          {
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${accessToken}`,
            },
          }
        )
      ).json();

      if (!status?.id) {
        return [];
      }

      const result: AnalyticsData[] = [];

      if (status.favourites_count !== undefined) {
        result.push({
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(status.favourites_count), date: today }],
        });
      }

      if (status.reblogs_count !== undefined) {
        result.push({
          label: 'Shares',
          percentageChange: 0,
          data: [{ total: String(status.reblogs_count), date: today }],
        });
      }

      if (status.replies_count !== undefined) {
        result.push({
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(status.replies_count), date: today }],
        });
      }

      return result;
    } catch (err: any) {
      console.error(
        'Error fetching Pixelfed post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }
}
