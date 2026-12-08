import { Injectable } from '@nestjs/common';
import { WebhooksRepository } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.repository';
import { WebhooksDto } from '@gitroom/nestjs-libraries/dtos/webhooks/webhooks.dto';

const maskWebhookUrl = (url: string) => {
  try {
    const parsed = new URL(url);
    return parsed.pathname === '/' && !parsed.search
      ? parsed.origin
      : `${parsed.origin}/•••`;
  } catch {
    return '•••';
  }
};

@Injectable()
export class WebhooksService {
  constructor(private _webhooksRepository: WebhooksRepository) {}

  getTotal(orgId: string) {
    return this._webhooksRepository.getTotal(orgId);
  }

  /**
   * A webhook's URL often carries its secret in the path or the query. A
   * member is shown where it goes (scheme and host) and nothing more; an
   * admin, who can change it, sees all of it.
   */
  async getWebhooks(orgId: string, maskUrls = false) {
    const webhooks = await this._webhooksRepository.getWebhooks(orgId);
    if (!maskUrls) {
      return webhooks;
    }
    return webhooks.map((webhook) => ({
      ...webhook,
      url: maskWebhookUrl(webhook.url),
    }));
  }

  createWebhook(orgId: string, body: WebhooksDto) {
    return this._webhooksRepository.createWebhook(orgId, body);
  }

  // PUT goes through here so an id that does not resolve 404s instead of
  // upserting a new row past the quota.
  async updateWebhook(orgId: string, body: WebhooksDto) {
    await this._webhooksRepository.assertWebhookExists(orgId, body.id);
    return this._webhooksRepository.createWebhook(orgId, body);
  }

  deleteWebhook(orgId: string, id: string) {
    return this._webhooksRepository.deleteWebhook(orgId, id);
  }
}
