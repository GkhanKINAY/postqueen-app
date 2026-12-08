import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { ApiTags } from '@nestjs/swagger';
import { WebhooksService } from '@gitroom/nestjs-libraries/database/prisma/webhooks/webhooks.service';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import {
  OnlyURL, UpdateDto, WebhooksDto
} from '@gitroom/nestjs-libraries/dtos/webhooks/webhooks.dto';
import { getSsrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { AuthorizationActions, Sections } from '@gitroom/backend/services/auth/permissions/permission.exception.class';

@ApiTags('Webhooks')
@Controller('/webhooks')
export class WebhookController {
  constructor(private _webhooksService: WebhooksService) {}

  @Get('/')
  async getStatistics(@GetOrgFromRequest() org: Organization) {
    // @ts-ignore
    const role = org.users?.[0]?.role;
    return this._webhooksService.getWebhooks(
      org.id,
      !['ADMIN', 'SUPERADMIN'].includes(role)
    );
  }

  // Admins only, every change: a webhook receives every post the workspace
  // publishes, and one a member made kept receiving them after the member
  // was removed.
  @Post('/')
  @CheckPolicies(
    [AuthorizationActions.Create, Sections.WEBHOOKS],
    [AuthorizationActions.Create, Sections.ADMIN]
  )
  async createAWebhook(
    @GetOrgFromRequest() org: Organization,
    @Body() body: WebhooksDto
  ) {
    return this._webhooksService.createWebhook(org.id, body);
  }

  @Put('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async updateWebhook(
    @GetOrgFromRequest() org: Organization,
    @Body() body: UpdateDto
  ) {
    return this._webhooksService.updateWebhook(org.id, body);
  }

  @Delete('/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async deleteWebhook(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string
  ) {
    return this._webhooksService.deleteWebhook(org.id, id);
  }

  @Post('/send')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  async sendWebhook(@Body() body: any, @Query() query: OnlyURL) {
    // The whole point of this button is to prove the endpoint works, so report
    // what happened. It used to swallow every failure and answer send: true.
    // Returning the real status makes this useful, but it also makes it a
    // probe: an authenticated caller picks the URL and reads the result back.
    // Pin DNS so it cannot be aimed at the private network, and cap it so it
    // cannot be used to hold a request open. Redirects are followed, matching
    // real delivery in post.activity — the dispatcher re-checks each hop, and
    // reporting a 301 as a failure marks working endpoints broken.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    try {
      const response = await fetch(query.url, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json' },
        signal: ac.signal,
        // @ts-ignore — undici option, not in lib.dom fetch types
        dispatcher: getSsrfSafeDispatcher(),
      });

      return {
        send: response.ok,
        status: response.status,
      };
    } catch (err) {
      return {
        send: false,
        error: (err as Error)?.message || 'Could not reach the URL',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
