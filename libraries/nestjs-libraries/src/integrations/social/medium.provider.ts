import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  BadBody,
  SocialAbstract,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import { MediumSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/medium.settings.dto';
import { Tool } from '@gitroom/nestjs-libraries/integrations/tool.decorator';

// Medium stopped issuing integration tokens and accepts no new OAuth
// application, so an account without an old token can only be reached the way
// the website does: with the session cookies of a signed-in browser.
// Such a channel keeps the cookie line as its access token, where an
// integration token is otherwise.
type MediumCookies = { sid: string; uid?: string; xsrf: string };

export class MediumProvider extends SocialAbstract implements SocialProvider {
  override maxConcurrentJob = 3; // Medium has lenient publishing limits
  identifier = 'medium';
  name = 'Medium';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'markdown' as const;
  dto = MediumSettingsDto;
  maxLength() {
    return 100000;
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (
      body.includes('Attention Required!') ||
      body.includes('Just a moment') ||
      body.includes('challenge-platform')
    ) {
      return {
        type: 'bad-body',
        value:
          'Medium refused the request from this server (Cloudflare challenge)',
      };
    }
    return undefined;
  }

  async generateAuthUrl() {
    const state = makeSecureId(6);
    return {
      url: state,
      codeVerifier: makeSecureId(10),
      state,
    };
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

  async customFields() {
    return [
      {
        key: 'apiKey',
        label: 'Integration token or session cookie',
        validation: `/^.{3,}$/`,
        type: 'password' as const,
        hint: 'Medium no longer issues integration tokens. Without one, sign in to medium.com in your browser and paste the value of the "sid" cookie, or the whole "sid=...; uid=...; xsrf=..." cookie line. Topics, canonical link and publications need an integration token.',
      },
    ];
  }

  // What the user pasted: a whole cookie line, the bare value of `sid`
  // (it starts with "1:"), or an integration token (undefined).
  private parseCookies(value: string): MediumCookies | undefined {
    const trimmed = (value || '').trim().replace(/^cookie:\s*/i, '');
    if (!/(^|;\s*)sid=/.test(trimmed)) {
      // Firefox shows the value split as 1: "...": take it back as 1:...
      const bare = trimmed.match(/^"?1\s*:\s*"?([^"\s;]+)"?$/);
      return bare ? { sid: `1:${bare[1]}`, xsrf: makeSecureId(16) } : undefined;
    }

    const cookies = trimmed.split(';').reduce((all, part) => {
      const index = part.indexOf('=');
      if (index === -1) {
        return all;
      }
      return {
        ...all,
        [part.slice(0, index).trim()]: part.slice(index + 1).trim(),
      };
    }, {} as Record<string, string>);

    return {
      sid: cookies.sid,
      ...(cookies.uid ? { uid: cookies.uid } : {}),
      // Medium compares the header with the cookie, so any value does when
      // the browser's own was not pasted.
      xsrf: cookies.xsrf || makeSecureId(16),
    };
  }

  private cookieLine(cookies: MediumCookies) {
    return [
      `sid=${cookies.sid}`,
      ...(cookies.uid ? [`uid=${cookies.uid}`] : []),
      `xsrf=${cookies.xsrf}`,
    ].join('; ');
  }

  private cookieHeaders(cookies: MediumCookies, referer = '') {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Origin: 'https://medium.com',
      Referer: `https://medium.com/${referer}`,
      'x-xsrf-token': cookies.xsrf,
      Cookie: this.cookieLine(cookies),
    };
  }

  private viewerRequest(cookies: MediumCookies) {
    return {
      method: 'POST',
      headers: {
        ...this.cookieHeaders(cookies),
        'graphql-operation': 'Viewer',
      },
      body: JSON.stringify({
        operationName: 'Viewer',
        query: 'query Viewer { viewer { id username name imageId } }',
        variables: {},
      }),
    };
  }

  private async graphql(
    cookies: MediumCookies,
    operationName: string,
    query: string,
    variables: Record<string, unknown>
  ) {
    const body = JSON.stringify({ operationName, query, variables });
    const { data, errors } = await (
      await this.fetch(
        'https://medium.com/_/graphql',
        {
          method: 'POST',
          headers: {
            ...this.cookieHeaders(cookies),
            'graphql-operation': operationName,
          },
          body,
        },
        this.identifier
      )
    ).json();

    if (errors?.length) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(errors),
        body,
        `Medium refused ${operationName}: ${
          errors[0]?.message || 'unknown error'
        }`
      );
    }

    return data || {};
  }

  // Bold, italic, inline code and links of one line, as the ranges Medium's
  // editor stores next to the plain text. Medium has no underline.
  private inlineMarkups(source: string) {
    const pattern =
      /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|`([^`]+)`|\*([^*\n]+)\*/g;
    const markups: Array<Record<string, unknown>> = [];
    let text = '';
    let last = 0;
    let match = pattern.exec(source);
    while (match) {
      const [, link, href, bold, underline, code, italic] = match;
      text += source.slice(last, match.index);
      const start = text.length;
      text += link ?? bold ?? underline ?? code ?? italic;
      if (underline === undefined) {
        markups.push({
          type:
            link !== undefined
              ? 3
              : bold !== undefined
              ? 1
              : code !== undefined
              ? 10
              : 2,
          start,
          end: text.length,
          ...(link !== undefined ? { href, anchorType: 0 } : {}),
        });
      }
      last = pattern.lastIndex;
      match = pattern.exec(source);
    }

    return { text: text + source.slice(last), markups };
  }

  // The story as the inserts Medium's editor sends when it saves. Paragraph
  // types: 1 text, 3 large heading (the first one is the title), 13 small
  // heading (right under the title: the subtitle), 9 bullet.
  private toDeltas(title: string, subtitle: string, message: string) {
    const blocks = (message || '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line)
      .map((line) => {
        const heading = line.match(/^(#{1,3})\s+(.*)$/);
        if (heading) {
          return { type: heading[1].length === 1 ? 3 : 13, source: heading[2] };
        }
        const bullet = line.match(/^[-*]\s+(.*)$/);
        if (bullet) {
          return { type: 9, source: bullet[1] };
        }
        return { type: 1, source: line };
      });

    return [
      { type: 3, source: title },
      ...(subtitle ? [{ type: 13, source: subtitle }] : []),
      ...blocks,
    ].map((block, index) => ({
      type: 1,
      index,
      paragraph: { type: block.type, ...this.inlineMarkups(block.source) },
    }));
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());
    const cookies = this.parseCookies(body.apiKey);
    if (cookies) {
      return this.authenticateWithCookies(cookies);
    }

    // A cookie line copied from document.cookie: the browser hides "sid"
    // from it, and an integration token holds neither "=" nor ";".
    if (/[=;]/.test(body.apiKey || '')) {
      return 'No "sid" cookie in what was pasted: copy its value from the cookies of medium.com in the developer tools of the browser';
    }

    try {
      const {
        data: { name, id, imageUrl, username },
      } = await (
        await fetch('https://api.medium.com/v1/me', {
          headers: {
            Authorization: `Bearer ${body.apiKey}`,
          },
        })
      ).json();

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: body.apiKey,
        id,
        name,
        picture: imageUrl || '',
        username,
      };
    } catch (err) {
      return 'Invalid credentials';
    }
  }

  private async authenticateWithCookies(cookies: MediumCookies) {
    try {
      const response = await fetch(
        'https://medium.com/_/graphql',
        this.viewerRequest(cookies)
      );
      const text = await response.text();
      const blocked = this.handleErrors(text);
      if (blocked) {
        return blocked.value;
      }

      const { id, name, username, imageId } =
        (text.startsWith('{') && JSON.parse(text)?.data?.viewer) || {};
      if (!id) {
        // Not the cookie itself: what Medium answered, to tell a signed-out
        // session from a changed or refused request.
        console.log(
          `Medium connect: HTTP ${response.status} ${text.slice(0, 300)}`
        );
        return `Medium did not accept the session cookie (HTTP ${response.status})`;
      }

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: this.cookieLine(cookies),
        id,
        name: name || username,
        picture: imageId
          ? `https://miro.medium.com/v2/resize:fill:176:176/${imageId}`
          : '',
        username,
      };
    } catch (err) {
      return 'Invalid session cookie';
    }
  }

  @Tool({
    description: 'List of publications',
    dataSchema: [],
    mcp: {
      title: 'List Publications',
      name: 'publicationsList',
      description:
        'List the Medium publications of the user a story can be published to',
    },
  })
  async publications(accessToken: string, _: any, id: string) {
    // Only the integration token API lists them.
    if (this.parseCookies(accessToken)) {
      return [];
    }

    const { data } = await (
      await fetch(`https://api.medium.com/v1/users/${id}/publications`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      })
    ).json();

    return data;
  }

  private async postWithCookies(
    cookies: MediumCookies,
    postDetails: PostDetails[]
  ): Promise<PostResponse[]> {
    const { settings } = postDetails?.[0] || { settings: {} };

    const { createPost } = await this.graphql(
      cookies,
      'CreatePostMutation',
      'mutation CreatePostMutation($input: CreatePostInput!) { createPost(input: $input) { id mediumUrl } }',
      { input: {} }
    );
    if (!createPost?.id) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(createPost || {}),
        '{}',
        'Medium did not create the draft'
      );
    }

    const deltas = JSON.stringify({
      baseRev: -1,
      rev: 0,
      deltas: this.toDeltas(
        settings.title,
        settings.subtitle,
        postDetails?.[0].message
      ),
    });
    // The answer starts with Medium's anti-JSON-hijacking line.
    const saved = JSON.parse(
      (
        await (
          await this.fetch(
            `https://medium.com/p/${createPost.id}/deltas`,
            {
              method: 'POST',
              headers: this.cookieHeaders(cookies, `p/${createPost.id}/edit`),
              body: deltas,
            },
            this.identifier
          )
        ).text()
      ).replace(/^\]\)\}while\(1\);<\/x>/, '') || '{}'
    );
    if (!saved.success) {
      throw new BadBody(
        this.identifier,
        JSON.stringify(saved),
        deltas,
        `Medium did not save the content of the draft ${createPost.mediumUrl}`
      );
    }

    const { publishPost } = await this.graphql(
      cookies,
      'PublishPostMutation',
      'mutation PublishPostMutation($postId: ID!) { publishPost(postId: $postId) { id mediumUrl } }',
      { postId: createPost.id }
    );

    return [
      {
        id: postDetails?.[0].id,
        status: 'completed',
        postId: publishPost?.id || createPost.id,
        releaseURL: publishPost?.mediumUrl || createPost.mediumUrl,
      },
    ];
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const cookies = this.parseCookies(accessToken);
    if (cookies) {
      return this.postWithCookies(cookies, postDetails);
    }

    const { settings } = postDetails?.[0] || { settings: {} };
    const { data } = await (
      await fetch(
        settings?.publication
          ? `https://api.medium.com/v1/publications/${settings?.publication}/posts`
          : `https://api.medium.com/v1/users/${id}/posts`,
        {
          method: 'POST',
          body: JSON.stringify({
            title: settings.title,
            contentFormat: 'markdown',
            content: postDetails?.[0].message,
            ...(settings.canonical ? { canonicalUrl: settings.canonical } : {}),
            ...(settings?.tags?.length
              ? { tags: settings?.tags?.map((p: any) => p.value) }
              : {}),
            publishStatus: settings?.publication ? 'draft' : 'public',
          }),
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
        }
      )
    ).json();

    return [
      {
        id: postDetails?.[0].id,
        status: 'completed',
        postId: data.id,
        releaseURL: data.url,
      },
    ];
  }
}
