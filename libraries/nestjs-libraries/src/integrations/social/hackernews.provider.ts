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
  RefreshToken,
  SocialAbstract,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';
import dayjs from 'dayjs';
import striptags from 'striptags';
import { Integration } from '@prisma/client';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { HackerNewsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/hackernews.dto';

// Hacker News has an API to read and none to write: a submission goes through
// the forms of the website, signed in with the account's name and password.
const SITE = 'https://news.ycombinator.com';

export class HackerNewsProvider
  extends SocialAbstract
  implements SocialProvider
{
  override maxConcurrentJob = 1; // Hacker News refuses an account that submits fast
  identifier = 'hackernews';
  name = 'Hacker News';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'none' as const;
  dto = HackerNewsDto;
  maxLength() {
    return 10000;
  }

  override handleErrors(
    body: string
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (body.includes('not able to serve your requests this quickly')) {
      return {
        type: 'retry',
        value: 'Hacker News rate limit reached, please try again later',
      };
    }

    return undefined;
  }

  async customFields() {
    return [
      {
        key: 'username',
        label: 'Username',
        validation: `/^[a-zA-Z0-9_-]{2,15}$/`,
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

  private headers(cookie = '') {
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Mozilla/5.0 (compatible; Postiz)',
      ...(cookie ? { Cookie: cookie } : {}),
    };
  }

  // Signs in as the website's form does. Hacker News answers a redirect that
  // sets the "user" cookie, or the page again with what is wrong.
  private async login(username: string, password: string) {
    const response = await fetch(`${SITE}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: this.headers(),
      body: new URLSearchParams({
        acct: username,
        pw: password,
        goto: 'news',
      }).toString(),
    });

    const cookie = (response.headers.get('set-cookie') || '').match(
      /user=[^;]+/
    )?.[0];
    if (cookie) {
      return { cookie };
    }

    return {
      error: (await response.text()).includes('Validation required')
        ? 'Hacker News asks for a captcha to sign in from this server, please try again later'
        : 'Invalid credentials',
    };
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
    refresh?: string;
  }) {
    const body = JSON.parse(Buffer.from(params.code, 'base64').toString());

    try {
      const { cookie, error } = await this.login(body.username, body.password);
      if (!cookie) {
        return error;
      }

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        accessToken: cookie,
        id: body.username,
        name: body.username,
        picture: '',
        username: body.username,
      };
    } catch (err) {
      return 'Invalid credentials';
    }
  }

  // The submit page holds a one-time "fnid" the submission must send back.
  // Signed out, Hacker News shows the login page instead, which has none.
  private async submitToken(cookie: string) {
    const page = await (
      await this.fetch(
        `${SITE}/submit`,
        { headers: this.headers(cookie) },
        this.identifier
      )
    ).text();

    return page.match(/name=["']fnid["'] value=["']([^"']+)["']/)?.[1];
  }

  // The cookie kept at connect time, or a new one when it no longer signs in.
  private async session(accessToken: string, integration: Integration) {
    const fnid = await this.submitToken(accessToken);
    if (fnid) {
      return { cookie: accessToken, fnid };
    }

    const { username, password } = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );
    const { cookie, error } = await this.login(username, password);
    const newFnid = cookie && (await this.submitToken(cookie));
    if (!cookie || !newFnid) {
      throw new RefreshToken(
        this.identifier,
        '{}',
        {} as BodyInit,
        error || 'Hacker News did not open the submit page'
      );
    }

    return { cookie, fnid: newFnid };
  }

  // Hacker News answers a submission with a redirect and not its id: the
  // newest entry of the account's submissions is the one just made.
  private async latestSubmission(cookie: string, username: string) {
    const page = await (
      await this.fetch(
        `${SITE}/submitted?id=${encodeURIComponent(username)}`,
        { headers: this.headers(cookie) },
        this.identifier
      )
    ).text();

    return page.match(/class=["']athing[^"']*["'] id=["'](\d+)["']/)?.[1];
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<HackerNewsDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const [firstPost] = postDetails;
    const { title, url } = firstPost.settings;
    if (!url && !firstPost.message?.trim()) {
      throw new BadBody(
        this.identifier,
        '{}',
        {} as BodyInit,
        'A Hacker News submission needs a link or a text'
      );
    }

    const { cookie, fnid } = await this.session(accessToken, integration);
    const response = await fetch(`${SITE}/r`, {
      method: 'POST',
      redirect: 'manual',
      headers: this.headers(cookie),
      body: new URLSearchParams({
        fnid,
        fnop: 'submit-page',
        title,
        url: url || '',
        text: firstPost.message || '',
      }).toString(),
    });

    // Anything but a redirect is the submit page again, with the reason.
    const location = response.headers.get('location');
    if (!location) {
      const page = striptags(await response.text())
        .replace(/\s+/g, ' ')
        .trim();
      throw new BadBody(
        this.identifier,
        page,
        {} as BodyInit,
        page.includes('posting too fast')
          ? 'Hacker News says this account is posting too fast'
          : 'Hacker News refused the submission'
      );
    }

    // A link already on Hacker News redirects to its existing discussion.
    const itemId =
      location.match(/item\?id=(\d+)/)?.[1] ||
      (await this.latestSubmission(cookie, id));

    return [
      {
        id: firstPost.id,
        postId: itemId || '',
        releaseURL: itemId
          ? `${SITE}/item?id=${itemId}`
          : `${SITE}/submitted?id=${encodeURIComponent(id)}`,
        status: 'published',
      },
    ];
  }

  async postAnalytics(
    integrationId: string,
    accessToken: string,
    postId: string
  ): Promise<AnalyticsData[]> {
    const today = dayjs().format('YYYY-MM-DD');

    if (!/^\d+$/.test(postId || '')) {
      return [];
    }

    try {
      // The public API, which needs no session
      const item = await (
        await this.fetch(
          `https://hacker-news.firebaseio.com/v0/item/${postId}.json`
        )
      ).json();

      if (!item) {
        return [];
      }

      return [
        {
          label: 'Points',
          percentageChange: 0,
          data: [{ total: String(item.score || 0), date: today }],
        },
        {
          label: 'Comments',
          percentageChange: 0,
          data: [{ total: String(item.descendants || 0), date: today }],
        },
      ];
    } catch (err: any) {
      console.error(
        'Error fetching Hacker News post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }
}
