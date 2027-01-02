import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { SocialAbstract } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import dayjs from 'dayjs';
import { sign } from 'jsonwebtoken';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { GhostDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/ghost.dto';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';

// The oldest Ghost the channel works with: `?source=html` came with 5.0
const GHOST_API_VERSION = 'v5.0';

@Rules(
  'Ghost publishes the content as an article with a title, the first attached picture becomes the feature image of the article, other attachments are not published and an article has no comments'
)
export class GhostProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Ghost sites are the customer's own servers
  identifier = 'ghost';
  name = 'Ghost';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'html' as const;
  dto = GhostDto;
  maxLength() {
    return 100000;
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (
      body.includes('UnauthorizedError') ||
      body.includes('Unknown Admin API Key') ||
      body.includes('Invalid token')
    ) {
      return {
        type: 'refresh-token',
        value:
          'The Ghost Admin API key is no longer valid, please reconnect the channel',
      };
    }

    if (body.includes('NoPermissionError')) {
      return {
        type: 'bad-body',
        value: 'The Ghost integration is not allowed to publish posts',
      };
    }

    if (body.includes('HostLimitError')) {
      return {
        type: 'bad-body',
        value: 'The plan of the Ghost site does not allow this',
      };
    }

    if (body.includes('RequestEntityTooLargeError')) {
      return {
        type: 'bad-body',
        value: 'The post is too large for the Ghost site',
      };
    }

    if (body.includes('ValidationError')) {
      return {
        type: 'bad-body',
        value: 'Ghost refused the post, check the title, the tags and the URLs',
      };
    }

    return undefined;
  }

  async customFields() {
    return [
      {
        key: 'url',
        label: 'API URL',
        defaultValue: '',
        validation: `/^https:\\/\\/[-a-zA-Z0-9.]+\\.[a-zA-Z]{2,}(:\\d{2,5})?(\\/[^\\s?#]*)?$/`,
        type: 'text' as const,
        hint: 'Shown with the key in Ghost Admin -> Settings -> Integrations -> your custom integration',
      },
      {
        key: 'key',
        label: 'Admin API key',
        validation: `/^\\s*[0-9a-fA-F]+:[0-9a-fA-F]+\\s*$/`,
        type: 'password' as const,
        hint: 'The Admin API key of the custom integration, not the Content API key',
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

  // Users paste the address with a trailing slash, or the address of the
  // admin panel itself
  private siteUrl(url: string) {
    return String(url || '')
      .trim()
      .replace(/\/+$/, '')
      .replace(/\/ghost(\/api(\/admin)?)?$/, '');
  }

  // Ghost takes a token signed with the key and valid for five minutes at
  // most, so one is signed for each call and the key itself is never sent
  private signToken(key: string) {
    const [id, secret] = String(key || '')
      .trim()
      .split(':');

    return sign({}, Buffer.from(secret || '', 'hex'), {
      keyid: id,
      algorithm: 'HS256',
      expiresIn: '5m',
      audience: '/admin/',
    });
  }

  private headers(key: string) {
    return {
      Authorization: `Ghost ${this.signToken(key)}`,
      'Accept-Version': GHOST_API_VERSION,
      'Content-Type': 'application/json',
    };
  }

  private getSite(integration: Integration): { url: string; key: string } {
    const body = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    return { url: this.siteUrl(body.url), key: body.key };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body: { url: string; key: string } = JSON.parse(
      Buffer.from(params.code, 'base64').toString()
    );

    const url = this.siteUrl(body.url);
    const [keyId, secret] = String(body.key || '')
      .trim()
      .split(':');

    if (
      !/^[0-9a-f]+$/i.test(keyId || '') ||
      !/^[0-9a-f]+$/i.test(secret || '')
    ) {
      return 'Invalid Admin API key: copy it from the custom integration in Ghost Admin';
    }

    // Every later request goes to this address with a token signed by the
    // key, so an internal address must not be saved as a channel. Opt-out
    // matches the dispatcher env.
    if (
      process.env.DISABLE_SSRF_PROTECTION !== 'true' &&
      !(await isSafePublicHttpsUrl(url))
    ) {
      return 'Invalid API URL: must be a public HTTPS address';
    }

    try {
      // The site endpoint answers without a key, reading the posts does not
      const check = await fetch(
        `${url}/ghost/api/admin/posts/?limit=1&fields=id`,
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: this.headers(body.key),
        }
      );

      if (check.status === 401 || check.status === 403) {
        return 'Invalid credentials';
      }

      if (!check.ok) {
        return `Ghost returned an unexpected error (HTTP ${check.status}). Check the API URL.`;
      }

      const { site } = await (
        await fetch(`${url}/ghost/api/admin/site/`, {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: this.headers(body.key),
        })
      ).json();

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        // the key stays in the encrypted details of the channel, its id is
        // the public half
        accessToken: keyId,
        id: Buffer.from(url).toString('base64'),
        name: site?.title || new URL(url).hostname,
        picture: site?.icon || site?.logo || '',
        username: new URL(site?.url || url).hostname,
      };
    } catch (e) {
      return 'Could not reach your Ghost site. Check the API URL and that the site is publicly accessible.';
    }
  }

  // Invoked from the backend HTTP endpoint (`/integrations/function`), which
  // is not a Temporal activity, so it uses a plain `fetch` with the SSRF guard
  // rather than `this.fetch`, as WordPress does.
  @Tool({
    description: 'Get list of tags',
    dataSchema: [],
    mcp: {
      title: 'List Tags',
      name: 'tagsList',
      description: 'List the tags the Ghost site already has',
    },
  })
  async tags(
    token: string,
    data: any,
    internalId: string,
    integration: Integration
  ) {
    const { url, key } = this.getSite(integration);

    const { tags } = await (
      await fetch(
        `${url}/ghost/api/admin/tags/?limit=100&fields=id,name&order=name%20asc`,
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: this.headers(key),
        }
      )
    ).json();

    return (Array.isArray(tags) ? tags : []).map((tag: any) => ({
      value: tag.name,
      label: tag.name,
    }));
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<GhostDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { url, key } = this.getSite(integration);

    const tags = (firstPost.settings.tags || [])
      .map((tag) => tag.value)
      .filter((f) => f);
    const picture = (firstPost.media || []).find(
      (media) => media.path.indexOf('mp4') === -1
    );

    const { posts } = await (
      await this.fetch(`${url}/ghost/api/admin/posts/?source=html`, {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        method: 'POST',
        headers: this.headers(key),
        body: JSON.stringify({
          posts: [
            {
              title: firstPost.settings.title,
              html: firstPost.message,
              status: 'published',
              ...(tags.length ? { tags } : {}),
              ...(firstPost.settings.canonical_url
                ? { canonical_url: firstPost.settings.canonical_url }
                : {}),
              ...(picture ? { feature_image: picture.path } : {}),
            },
          ],
        }),
      })
    ).json();

    return [
      {
        id: firstPost.id,
        status: 'completed',
        postId: String(posts[0].id),
        releaseURL: posts[0].url,
      },
    ];
  }
}
