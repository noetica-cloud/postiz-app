import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import {
  BadBody,
  SocialAbstract,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { DiscourseDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/discourse.dto';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';

@Rules(
  'Discourse publishes a new topic: the content is markdown, a title and a category are required (list the categories with the categories tool), attached pictures are added at the end of the content, comments become replies in the topic'
)
export class DiscourseProvider
  extends SocialAbstract
  implements SocialProvider
{
  override maxConcurrentJob = 1; // Discourse rate limits the topics and posts of a user
  identifier = 'discourse';
  name = 'Discourse';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'markdown' as const;
  dto = DiscourseDto;
  maxLength() {
    return 32000;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (status === 429 || body.includes('"error_type":"rate_limit"')) {
      return {
        type: 'retry',
        value: 'Discourse rate limit reached, please try again later',
      };
    }

    if (body.includes('API username or key is invalid')) {
      return {
        type: 'refresh-token',
        value:
          'The Discourse API key is no longer valid, please reconnect the channel',
      };
    }

    if (body.includes('"error_type":"invalid_access"')) {
      return {
        type: 'bad-body',
        value:
          'This Discourse user or API key is not allowed to post here, check the category and the scopes of the key',
      };
    }

    if (body.includes('"error_type":"not_found"')) {
      return {
        type: 'bad-body',
        value: 'The Discourse category or topic was not found',
      };
    }

    // Discourse explains a refused post in "errors", e.g. a title too short
    const errors = this.readErrors(body);
    if (errors) {
      return {
        type: 'bad-body',
        value: errors,
      };
    }

    return undefined;
  }

  private readErrors(body: string) {
    try {
      const { errors } = JSON.parse(body);
      if (!Array.isArray(errors)) {
        return '';
      }
      return errors
        .filter((error: any) => typeof error === 'string')
        .join(', ');
    } catch (err) {
      return '';
    }
  }

  async customFields() {
    return [
      {
        key: 'url',
        label: 'Forum URL',
        defaultValue: '',
        validation: `/^https:\\/\\/[-a-zA-Z0-9@:%._\\+~#=]{1,256}\\.[a-zA-Z0-9()]{1,63}\\b([-a-zA-Z0-9()@:%_\\+.~#?&//=]*)$/`,
        type: 'text' as const,
      },
      {
        key: 'username',
        label: 'API Username',
        validation: `/^[a-zA-Z0-9_.-]{1,60}$/`,
        type: 'text' as const,
      },
      {
        key: 'apiKey',
        label: 'API Key',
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

  private cleanUrl(url: string) {
    return String(url || '')
      .trim()
      .replace(/\/+$/, '');
  }

  private headers(username: string, apiKey: string) {
    return {
      'Api-Key': apiKey,
      'Api-Username': username,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body: { url: string; username: string; apiKey: string } = JSON.parse(
      Buffer.from(params.code, 'base64').toString()
    );
    const url = this.cleanUrl(body.url);

    // The forum URL is user supplied: the dispatcher blocks a private address
    // on every request, this check also stops one from being saved as a
    // channel. Opt-out matches the dispatcher env.
    if (
      process.env.DISABLE_SSRF_PROTECTION !== 'true' &&
      !(await isSafePublicHttpsUrl(url))
    ) {
      return 'Invalid forum URL: must be a public HTTPS address';
    }

    try {
      const load = await fetch(
        `${url}/u/${encodeURIComponent(body.username)}.json`,
        {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers: this.headers(body.username, body.apiKey),
        }
      );

      if (load.status !== 200) {
        return 'Invalid credentials';
      }

      const { user } = await load.json();
      if (!user?.id) {
        return 'Invalid credentials';
      }

      const picture = String(user.avatar_template || '').replace(
        '{size}',
        '120'
      );

      return {
        // The API key stays in the encrypted instance details, every request
        // reads it from there: the token only has to be filled
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: makeSecureId(10),
        id: `${new URL(url).host}_${user.id}`,
        name: user.name || user.username || body.username,
        picture: picture.indexOf('/') === 0 ? url + picture : picture,
        username: user.username || body.username,
      };
    } catch (e) {
      return 'Invalid credentials';
    }
  }

  private getInstance(integration: Integration) {
    const body: { url: string; username: string; apiKey: string } = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    return {
      url: this.cleanUrl(body.url),
      headers: this.headers(body.username, body.apiKey),
    };
  }

  // Pictures and videos go inside the markdown, Discourse has no attachment
  private withMedia(post: PostDetails<DiscourseDto>) {
    const media = (post.media || []).map((m) =>
      m.path.indexOf('mp4') > -1 ? m.path : `![${m.alt || ''}](${m.path})`
    );

    return [post.message, ...media].filter((f) => f).join('\n\n');
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<DiscourseDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { url, headers } = this.getInstance(integration);

    const body = JSON.stringify({
      title: firstPost.settings.title,
      raw: this.withMedia(firstPost),
      category: +firstPost.settings.category,
    });

    const topic = await (
      await this.fetch(`${url}/posts.json`, {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        method: 'POST',
        headers,
        body,
      })
    ).json();

    // A forum that reviews new topics answers 200 without a topic
    if (!topic?.topic_id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ action: topic?.action }),
        body,
        topic?.action === 'enqueued'
          ? 'Discourse holds this topic for the approval of a moderator, it will appear on the forum once approved'
          : 'Discourse did not create the topic'
      );
    }

    return [
      {
        id: firstPost.id,
        postId: String(topic.topic_id),
        releaseURL: `${url}/t/${topic.topic_slug || 'topic'}/${topic.topic_id}`,
        status: 'published',
      },
    ];
  }

  async comment(
    id: string,
    postId: string,
    lastCommentId: string | undefined,
    accessToken: string,
    postDetails: PostDetails<DiscourseDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [commentPost] = postDetails;
    const { url, headers } = this.getInstance(integration);

    const body = JSON.stringify({
      topic_id: +postId,
      raw: this.withMedia(commentPost),
    });

    const reply = await (
      await this.fetch(`${url}/posts.json`, {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        method: 'POST',
        headers,
        body,
      })
    ).json();

    if (!reply?.id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify({ action: reply?.action }),
        body,
        reply?.action === 'enqueued'
          ? 'Discourse holds this reply for the approval of a moderator, it will appear on the forum once approved'
          : 'Discourse did not create the reply'
      );
    }

    return [
      {
        id: commentPost.id,
        postId: String(reply.id),
        releaseURL: `${url}/t/${reply.topic_slug || 'topic'}/${
          reply.topic_id
        }/${reply.post_number}`,
        status: 'published',
      },
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string,
    fromDate: number,
    integration?: Integration
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    if (!integration?.customInstanceDetails || !/^\d+$/.test(postId)) {
      return [];
    }

    try {
      const { url, headers } = this.getInstance(integration);

      const topic = await (
        await this.fetch(`${url}/t/${postId}.json`, {
          // @ts-ignore - undici-only option; blocks SSRF to internal IPs
          dispatcher: getSsrfSafeDispatcher(),
          headers,
        })
      ).json();

      if (!topic?.id) {
        return [];
      }

      return [
        {
          label: 'Views',
          percentageChange: 0,
          data: [{ total: String(topic.views || 0), date: today }],
        },
        {
          label: 'Likes',
          percentageChange: 0,
          data: [{ total: String(topic.like_count || 0), date: today }],
        },
        {
          label: 'Replies',
          percentageChange: 0,
          data: [
            {
              total: String(Math.max((topic.posts_count || 1) - 1, 0)),
              date: today,
            },
          ],
        },
      ];
    } catch (err: any) {
      console.error(
        'Error fetching Discourse topic analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }

  @Tool({
    description: 'List of the categories of the forum',
    dataSchema: [],
    mcp: {
      title: 'List Categories',
      name: 'categoriesList',
      description:
        'List the categories of the Discourse forum a topic can be published to',
    },
  })
  async categories(
    accessToken: string,
    data: any,
    id: string,
    integration: Integration
  ) {
    const { url, headers } = this.getInstance(integration);

    const { category_list } = await (
      await this.fetch(`${url}/categories.json?include_subcategories=true`, {
        // @ts-ignore - undici-only option; blocks SSRF to internal IPs
        dispatcher: getSsrfSafeDispatcher(),
        headers,
      })
    ).json();

    return (category_list?.categories || []).flatMap((category: any) => [
      { id: String(category.id), name: category.name },
      ...(category.subcategory_list || []).map((sub: any) => ({
        id: String(sub.id),
        name: `${category.name} / ${sub.name}`,
      })),
    ]);
  }
}
