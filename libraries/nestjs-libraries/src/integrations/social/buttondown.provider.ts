import { makeSecureId } from '@gitroom/nestjs-libraries/services/make.secure.id';
import { SocialAbstract } from '../social.abstract';
import {
  AnalyticsData,
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from './social.integrations.interface';
import dayjs from 'dayjs';
import { Integration } from '@prisma/client';
import { ButtondownDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/buttondown.dto';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { Rules } from '@gitroom/nestjs-libraries/chat/rules.description.decorator';

@Rules(
  'Buttondown sends the content as an email to every subscriber of the newsletter and it cannot be taken back: pictures go inside the content as <img src="..."> where they should appear, the src must be a picture from the media library (upload it with uploadFromUrlTool first), attachments are not sent'
)
export class ButtondownProvider
  extends SocialAbstract
  implements SocialProvider
{
  override maxConcurrentJob = 1; // one email at a time per newsletter
  identifier = 'buttondown';
  name = 'Buttondown';
  isBetweenSteps = false;
  scopes = [] as string[];
  editor = 'html' as const;
  dto = ButtondownDto;

  private api = 'https://api.buttondown.com/v1';

  maxLength() {
    return 100000000;
  }

  inlineImages() {
    return true;
  }

  override handleErrors(
    body: string,
    status: number
  ):
    | { type: 'refresh-token' | 'bad-body' | 'retry'; value: string }
    | undefined {
    if (status === 401) {
      return {
        type: 'refresh-token',
        value:
          'The Buttondown API key is no longer valid, please reconnect the channel',
      };
    }

    if (body.includes('sending_requires_confirmation')) {
      return {
        type: 'bad-body',
        value:
          'Buttondown did not accept that this API key sends emails, check the key in Buttondown',
      };
    }

    if (body.includes('email_not_confirmed')) {
      return {
        type: 'bad-body',
        value:
          'Confirm the email address of your Buttondown account before sending',
      };
    }

    if (body.includes('email_duplicate')) {
      return {
        type: 'bad-body',
        value: 'Buttondown already has this email, it was not sent again',
      };
    }

    if (body.includes('subject_invalid')) {
      return {
        type: 'bad-body',
        value: 'Buttondown refused the subject of this email',
      };
    }

    if (body.includes('body_invalid')) {
      return {
        type: 'bad-body',
        value: 'Buttondown refused the content of this email',
      };
    }

    // Without this a 500 is sent again, and an email that Buttondown took
    // before failing would go out twice
    if (status >= 500) {
      return {
        type: 'bad-body',
        value:
          'Buttondown failed to answer, check the newsletter before sending this email again',
      };
    }

    return undefined;
  }

  async customFields() {
    return [
      {
        key: 'apiKey',
        label: 'API Key',
        validation: `/^\\S{8,}$/`,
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
    const body: { apiKey: string } = JSON.parse(
      Buffer.from(params.code, 'base64').toString()
    );
    const apiKey = String(body.apiKey || '').trim();

    try {
      const { results } = await (
        await this.fetch(`${this.api}/newsletters`, {
          headers: {
            Accept: 'application/json',
            Authorization: `Token ${apiKey}`,
          },
        })
      ).json();

      // The list holds every newsletter of the account, the emails go to the
      // one the key belongs to. A secondary key is not shown (api_key is
      // null), so it can only be told apart when there is one newsletter
      const newsletter =
        results.find(
          (p: any) =>
            p.api_key && p.api_key.toLowerCase() === apiKey.toLowerCase()
        ) || (results.length === 1 ? results[0] : undefined);

      if (!newsletter) {
        return 'Use the primary API key of the newsletter, this key does not tell which newsletter it belongs to';
      }

      return {
        refreshToken: '',
        expiresIn: dayjs().add(100, 'years').unix() - dayjs().unix(),
        // the key stays in the encrypted custom fields
        accessToken: newsletter.id,
        id: newsletter.id,
        name: newsletter.name || newsletter.username,
        picture: newsletter.icon || '',
        username: newsletter.username,
      };
    } catch (e) {
      // nothing is logged: the answer of this call holds the API keys
      return 'Invalid API key';
    }
  }

  // An email cannot be unsent, so every email carries the id of its post and
  // a post that already has its email does not get another one when the
  // publication runs again
  private async sentEmail(apiKey: string, id: string) {
    const { results } = await (
      await this.fetch(
        `${this.api}/emails?ordering=-creation_date&excluded_fields=body`,
        {
          headers: {
            Accept: 'application/json',
            Authorization: `Token ${apiKey}`,
          },
        }
      )
    ).json();

    return (results || []).find((p: any) => p?.metadata?.postiz === id);
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<ButtondownDto>[],
    integration: Integration
  ): Promise<PostResponse[]> {
    const { apiKey }: { apiKey: string } = JSON.parse(
      AuthService.fixedDecryption(integration.customInstanceDetails!)
    );

    const email =
      (await this.sentEmail(apiKey.trim(), postDetails[0].id)) ||
      (await (
        await this.fetch(`${this.api}/emails`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Token ${apiKey.trim()}`,
            // Buttondown asks for it the first time a key sends an email
            'X-Buttondown-Live-Dangerously': 'true',
          },
          body: JSON.stringify({
            subject: postDetails[0].settings.subject,
            // the comment tells Buttondown that the content is HTML
            body: `<!-- buttondown-editor-mode: fancy -->${postDetails[0].message}`,
            // 'draft' would leave it unsent, Postiz already waited for the date
            status: 'about_to_send',
            metadata: { postiz: postDetails[0].id },
          }),
        })
      ).json());

    return [
      {
        id: postDetails[0].id,
        status: 'completed',
        releaseURL:
          email.absolute_url ||
          `https://buttondown.com/${integration.profile}/archive/`,
        postId: email.id,
      },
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
      const { apiKey }: { apiKey: string } = JSON.parse(
        AuthService.fixedDecryption(integration.customInstanceDetails)
      );

      const analytics = await (
        await this.fetch(
          `${this.api}/emails/${encodeURIComponent(postId)}/analytics`,
          {
            headers: {
              Accept: 'application/json',
              Authorization: `Token ${apiKey.trim()}`,
            },
          }
        )
      ).json();

      return [
        { label: 'Recipients', value: analytics.recipients },
        { label: 'Deliveries', value: analytics.deliveries },
        { label: 'Opens', value: analytics.opens },
        { label: 'Clicks', value: analytics.clicks },
        { label: 'Unsubscriptions', value: analytics.unsubscriptions },
      ]
        .filter((p) => p.value !== undefined)
        .map((p) => ({
          label: p.label,
          percentageChange: 0,
          data: [{ total: String(p.value), date: today }],
        }));
    } catch (err: any) {
      // The key is static, a refresh cannot fix a rejected one
      console.error(
        'Error fetching Buttondown post analytics:',
        err?.cause?.code || err?.message || err
      );
      return [];
    }
  }
}
