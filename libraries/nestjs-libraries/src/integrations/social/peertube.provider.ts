import {
  AuthTokenDetails,
  PendingCheckResponse,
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
  stripQuery,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { PeertubeDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/peertube.dto';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { setHeartbeatDetails } from '@gitroom/nestjs-libraries/temporal/temporal.heartbeat';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';

type PeertubePending = {
  uploadId: string;
  videoSize: number;
  path: string;
  uploadedBytes: number;
};

@Rules(
  'PeerTube must have one video attachment, it cannot be empty. The text of the post is the description of the video.'
)
export class PeertubeProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // PeerTube instances allow 15 logins in 5 minutes
  identifier = 'peertube';
  name = 'PeerTube';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'normal' as const;
  dto = PeertubeDto;
  maxLength() {
    return 10000;
  }

  // PeerTube refuses a chunk (other than the last one) smaller than 1/10,000
  // of the file, see peertubeChunkSize.
  private static readonly PEERTUBE_CHUNK_SIZE = 8 * 1024 * 1024;
  // Keep each upload batch well below the activity timeout, the workflow
  // calls finalizePost again for the remaining bytes.
  private static readonly PEERTUBE_UPLOAD_BATCH_MS = 4 * 60 * 1000;

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('missing_two_factor')) {
      return {
        type: 'refresh-token',
        value:
          'This PeerTube account now asks for a two factor code, which is not supported',
      };
    }

    if (
      body.includes('invalid_grant') ||
      body.includes('invalid_client') ||
      body.includes('invalid_token')
    ) {
      return {
        type: 'refresh-token',
        value:
          'PeerTube no longer accepts the saved credentials, please reconnect the channel',
      };
    }

    if (body.includes('quota_reached')) {
      return {
        type: 'bad-body',
        value: 'The video quota of this PeerTube account is reached',
      };
    }

    if (body.includes('max_file_size_reached') || status === 413) {
      return {
        type: 'bad-body',
        value: 'The video is larger than what this PeerTube instance accepts',
      };
    }

    if (status === 415) {
      return {
        type: 'bad-body',
        value: 'This PeerTube instance does not accept this type of video',
      };
    }

    if (status === 422) {
      return {
        type: 'bad-body',
        value: 'PeerTube could not read the video',
      };
    }

    if (body.includes('channelId')) {
      return {
        type: 'bad-body',
        value:
          'The selected PeerTube channel is not available, please pick another one',
      };
    }

    return undefined;
  }

  override async checkValidity(
    items: Array<ValidityMedia[]>
  ): Promise<string | true> {
    const [firstItems] = items ?? [];
    if (items?.[0]?.length !== 1) {
      return 'You need one media';
    }

    if ((firstItems?.[0]?.path?.indexOf?.('mp4') ?? -1) === -1) {
      return 'Item must be a video';
    }

    return true;
  }

  async customFields() {
    return [
      {
        key: 'service',
        label: 'Instance URL',
        defaultValue: 'https://',
        validation: `/^https:\\/\\/[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,6}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)$/`,
        type: 'text' as const,
      },
      {
        key: 'username',
        label: 'Username',
        validation: `/^.{1,}$/`,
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

  // Nothing to renew here: this method only receives the refresh token, and
  // not the instance it belongs to. Every call signs in again with the saved
  // credentials instead (see session), as Lemmy does.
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

  // The password grant of PeerTube: the instance gives its own OAuth client,
  // then a token for the username and password.
  private async login(service: string, username: string, password: string) {
    const client = await fetch(service + '/api/v1/oauth-clients/local', {
      // @ts-ignore - undici-only option; blocks SSRF to internal IPs
      dispatcher: getSsrfSafeDispatcher(),
    });

    if (!client.ok) {
      return { status: client.status, body: await client.text() };
    }

    const { client_id, client_secret } = await client.json();

    const token = await fetch(service + '/api/v1/users/token', {
      // @ts-ignore - undici-only option; blocks SSRF to internal IPs
      dispatcher: getSsrfSafeDispatcher(),
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id,
        client_secret,
        grant_type: 'password',
        username,
        password,
      }).toString(),
    });

    if (!token.ok) {
      return { status: token.status, body: await token.text() };
    }

    const { access_token, refresh_token } = await token.json();
    return {
      status: token.status,
      body: '{}',
      accessToken: access_token as string,
      refreshToken: refresh_token as string,
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    const service = String(body.service || '').replace(/\/+$/, '');

    // The dispatcher only blocks private IPs at connect time; this check also
    // stops an internal address from being saved as an integration. Opt-out
    // matches the dispatcher env.
    if (
      process.env.DISABLE_SSRF_PROTECTION !== 'true' &&
      !(await isSafePublicHttpsUrl(service))
    ) {
      return 'Invalid instance URL: must be a public HTTPS address';
    }

    try {
      const login = await this.login(service, body.username, body.password);

      if (login.body.includes('missing_two_factor')) {
        return 'This account asks for a two factor code, which is not supported';
      }

      if (!login.accessToken) {
        return 'Invalid credentials';
      }

      const { account } = await (
        await fetch(service + '/api/v1/users/me', {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: {
            Authorization: `Bearer ${login.accessToken}`,
          },
        })
      ).json();

      const [avatar] = [...(account.avatars || [])].sort(
        (a: any, b: any) => (b.width || 0) - (a.width || 0)
      );

      return {
        refreshToken: login.refreshToken || '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: login.accessToken,
        // account ids start at 1 on every instance
        id: `${account.id}@${account.host}`,
        name: account.displayName || account.name || '',
        picture: avatar?.fileUrl || (avatar?.path ? service + avatar.path : ''),
        username: `${account.name}@${account.host}`,
      };
    } catch (e) {
      return 'Invalid credentials';
    }
  }

  // The token kept at connect time lasts one day, so each call signs in again
  // with the saved credentials.
  private async session(
    integration: Integration
  ): Promise<{ token: string; service: string }> {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    const service = String(body.service || '').replace(/\/+$/, '');

    setHeartbeatDetails('peertube: sign in');
    const login = await this.login(service, body.username, body.password);
    if (login.accessToken) {
      return { token: login.accessToken, service };
    }

    // Rebuilt from the answer alone: the request holds the saved password,
    // which must reach neither the Temporal history nor the Errors table.
    const handleError = this.handleErrors(login.body || '{}', login.status);

    if (login.status === 429 || login.status >= 500) {
      throw new Error(`PeerTube sign in failed with ${login.status}`);
    }

    if (login.status === 401 || handleError?.type === 'refresh-token') {
      throw new RefreshToken(
        this.identifier,
        login.body,
        {} as BodyInit,
        handleError?.value ||
          'PeerTube no longer accepts the saved credentials, please reconnect the channel'
      );
    }

    throw new BadBody(
      this.identifier,
      login.body,
      {} as BodyInit,
      handleError?.value || 'Could not sign in to the PeerTube instance'
    );
  }

  private peertubeUploadUrl(service: string, uploadId: string) {
    return `${service}/api/v1/videos/upload-resumable?upload_id=${encodeURIComponent(
      uploadId
    )}`;
  }

  // 8MB, or more for a file so large that 8MB would be under the 1/10,000 of
  // its size PeerTube asks of every chunk but the last.
  private peertubeChunkSize(videoSize: number) {
    return Math.max(
      PeertubeProvider.PEERTUBE_CHUNK_SIZE,
      Math.ceil(videoSize / 10000)
    );
  }

  // The answer to a chunk, or to the status request: the created video when
  // the upload completed, or the byte offset to resume from. The global fetch
  // is used because PeerTube answers 308 (Resume Incomplete) while bytes are
  // missing, which this.fetch would treat as an error.
  private async peertubeUploadAnswer(
    answer: Response
  ): Promise<
    | { video: { uuid: string; shortUUID: string } }
    | { uploadedBytes: number | undefined }
  > {
    if (answer.status === 200 || answer.status === 201) {
      const { video } = await answer.json();
      return { video };
    }

    if (answer.status === 308) {
      const range = answer.headers.get('range');
      return {
        uploadedBytes: range ? Number(range.split('-')[1]) + 1 : undefined,
      };
    }

    const text = (await answer.text().catch(() => '')) || '{}';

    // Too many requests, or the instance is still working on the upload (503):
    // the session stays resumable, a plain error makes the workflow check
    // again instead of failing the upload.
    if (answer.status === 429 || answer.status >= 500) {
      throw new Error(`PeerTube upload failed with ${answer.status}`);
    }

    const handleError = this.handleErrors(text, answer.status);

    if (answer.status === 401 || handleError?.type === 'refresh-token') {
      throw new RefreshToken(this.identifier, text, '{}', handleError?.value);
    }

    throw new BadBody(
      this.identifier,
      text,
      '{}',
      answer.status === 404
        ? 'The upload session expired before the video was uploaded, please post again'
        : handleError?.value || 'Failed to upload the video to PeerTube'
    );
  }

  // Asks the upload session for the truth, without sending any byte.
  private async peertubeUploadStatus(
    service: string,
    token: string,
    pendingData: PeertubePending
  ) {
    setHeartbeatDetails('peertube: probe resumable session');
    return this.peertubeUploadAnswer(
      await fetch(this.peertubeUploadUrl(service, pendingData.uploadId), {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        method: 'PUT',
        redirect: 'manual',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Range': `bytes */${pendingData.videoSize}`,
        },
      })
    );
  }

  private peertubeCompleted(
    service: string,
    video: { uuid: string; shortUUID: string }
  ): PendingCheckResponse {
    return {
      status: 'completed',
      postId: String(video.uuid),
      releaseURL: `${service}/w/${video.shortUUID}`,
    };
  }

  async postPending(
    id: string,
    accessToken: string,
    postDetails: PostDetails<PeertubeDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { settings } = firstPost;
    const path = firstPost?.media?.[0]?.path;
    if (!path) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'A PeerTube post needs a video'
      );
    }

    const videoSize = await this.mediaSize(path, this.identifier);
    const { token, service } = await this.session(integration);
    const filename = stripQuery(path).split('/').pop() || '';

    // Start a resumable upload session: the video only exists once the last
    // byte is received, so nothing here is irreversible yet - the bytes
    // themselves are sent by finalizePost, outside this activity.
    const create = await this.fetch(
      service + '/api/v1/videos/upload-resumable',
      {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': 'video/mp4',
          'X-Upload-Content-Length': String(videoSize),
        },
        body: JSON.stringify({
          name: settings.title,
          channelId: +settings.channel,
          // 1 is "Public"
          privacy: 1,
          filename: filename.endsWith('.mp4') ? filename : 'video.mp4',
          ...(firstPost.message ? { description: firstPost.message } : {}),
          ...(settings?.tags?.length
            ? { tags: settings.tags.map((p) => p.label) }
            : {}),
        }),
      },
      this.identifier
    );

    // PeerTube gives the session as a path (or a full URL) holding its id
    const uploadId = new URL(
      create.headers.get('location') || '',
      service + '/'
    ).searchParams.get('upload_id');
    if (!uploadId) {
      throw new BadBody(
        this.identifier,
        '{}',
        '{}',
        'Could not start the video upload, please try again'
      );
    }

    return [
      {
        id: firstPost.id,
        releaseURL: '',
        postId: '',
        status: 'pending',
        pendingData: {
          uploadId,
          videoSize,
          path,
          uploadedBytes: 0,
        },
      },
    ];
  }

  override async checkPostStatus(
    accessToken: string,
    pendingData: PeertubePending,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    let probe:
      | { video: { uuid: string; shortUUID: string } }
      | { uploadedBytes: number | undefined };
    let service: string;
    try {
      const session = await this.session(integration);
      service = session.service;
      probe = await this.peertubeUploadStatus(
        service,
        session.token,
        pendingData
      );
    } catch (err) {
      if (err instanceof RefreshToken || err instanceof BadBody) {
        throw err;
      }

      // transient network error, the workflow will check again
      return { status: 'pending', pendingData };
    }

    // the upload completed: the video exists
    if ('video' in probe) {
      return this.peertubeCompleted(service, probe.video);
    }

    // bytes are still missing, finalizePost resumes from the exact offset
    return {
      status: 'ready',
      pendingData: { ...pendingData, uploadedBytes: probe.uploadedBytes || 0 },
    };
  }

  override async finalizePost(
    accessToken: string,
    pendingData: PeertubePending,
    integration: Integration
  ): Promise<PendingCheckResponse> {
    const { token, service } = await this.session(integration);

    // ask the session for the truth before sending anything - a previous
    // run may have died mid-chunk, or even completed without us knowing
    const probe = await this.peertubeUploadStatus(service, token, pendingData);
    if ('video' in probe) {
      return this.peertubeCompleted(service, probe.video);
    }

    const started = Date.now();
    const chunkSize = this.peertubeChunkSize(pendingData.videoSize);
    let uploaded = probe.uploadedBytes || 0;

    while (uploaded < pendingData.videoSize) {
      // batch budget exhausted: hand back to the workflow, the next
      // finalizePost resumes from the offset the session reports
      if (Date.now() - started > PeertubeProvider.PEERTUBE_UPLOAD_BATCH_MS) {
        return {
          status: 'pending',
          pendingData: { ...pendingData, uploadedBytes: uploaded },
        };
      }

      const end = Math.min(uploaded + chunkSize, pendingData.videoSize) - 1;
      // one chunk in memory at a time, never the whole video
      const body = await this.mediaChunk(
        pendingData.path,
        uploaded,
        end,
        this.identifier
      );

      setHeartbeatDetails('peertube: upload chunk');
      const upload = await this.peertubeUploadAnswer(
        await fetch(this.peertubeUploadUrl(service, pendingData.uploadId), {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          method: 'PUT',
          redirect: 'manual',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${uploaded}-${end}/${pendingData.videoSize}`,
          },
          body,
        })
      );

      // final chunk received: the video now exists on the channel
      if ('video' in upload) {
        return this.peertubeCompleted(service, upload.video);
      }

      // no committed range reported: don't guess the offset, let the next
      // probe find the truth
      if (upload.uploadedBytes === undefined) {
        return {
          status: 'pending',
          pendingData: { ...pendingData, uploadedBytes: uploaded },
        };
      }

      // more bytes expected, resume from the offset the session reports
      uploaded = upload.uploadedBytes;
    }

    // all bytes sent without a confirmation, the next check asks the session
    return {
      status: 'pending',
      pendingData: { ...pendingData, uploadedBytes: uploaded },
    };
  }

  // Blocking flavor for a caller that does not resolve a `pending` response:
  // the upload runs inside the call.
  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<PeertubeDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [response] = await this.postPending(
      id,
      accessToken,
      postDetails,
      integration
    );

    let pendingData = response.pendingData;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const finalize = await this.finalizePost(
        accessToken,
        pendingData,
        integration
      );

      if (finalize.status === 'completed') {
        return [
          {
            id: response.id,
            releaseURL: finalize.releaseURL,
            postId: finalize.postId,
            status: 'success',
          },
        ];
      }

      pendingData = finalize.pendingData;
    }
  }

  @Tool({
    description: 'List of the video channels of the account',
    dataSchema: [],
    mcp: {
      title: 'List Channels',
      name: 'channelsList',
      description: 'List the PeerTube channels a video can be published to',
    },
  })
  async channels(
    accessToken: string,
    data: any,
    id: string,
    integration: Integration
  ) {
    const { token, service } = await this.session(integration);

    const { videoChannels } = await (
      await this.fetch(
        service + '/api/v1/users/me',
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
        this.identifier
      )
    ).json();

    return (videoChannels || []).map((p: any) => ({
      id: String(p.id),
      name: p.displayName || p.name,
    }));
  }
}
