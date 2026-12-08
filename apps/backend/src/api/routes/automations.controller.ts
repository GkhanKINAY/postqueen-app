import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { ApiTags } from '@nestjs/swagger';
import { AutomationService } from '@gitroom/nestjs-libraries/database/prisma/automations/automation.service';
import {
  AutomationActivationDto,
  AutomationDto,
} from '@gitroom/nestjs-libraries/dtos/automations/automation.dto';
import { CheckPolicies } from '@gitroom/backend/services/auth/permissions/permissions.ability';
import {
  AuthorizationActions,
  Sections,
} from '@gitroom/backend/services/auth/permissions/permission.exception.class';

// Comment automations. Every member can see them; only an admin of the
// workspace can create, change, switch or delete one, since an automation
// answers in the workspace's name on its channels.
@ApiTags('Automations')
@Controller('/automations')
export class AutomationsController {
  constructor(private _automationService: AutomationService) {}

  // the platforms that can run automations and their actions
  @Get('/types')
  getAutomationTypes() {
    return this._automationService.getAutomationTypes();
  }

  @Get('/')
  getAutomations(@GetOrgFromRequest() org: Organization) {
    return this._automationService.getAutomations(org.id);
  }

  // the people a post's automation reached
  @Get('/post/:id')
  getPostRuns(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return this._automationService.getPostRuns(org.id, id);
  }

  @Get('/:id')
  getAutomation(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    return this._automationService.getAutomation(org.id, id);
  }

  @Post('/')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  createAutomation(
    @GetOrgFromRequest() org: Organization,
    @Body() body: AutomationDto,
  ) {
    return this._automationService.createOrUpdateAutomation(org.id, body);
  }

  @Put('/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  updateAutomation(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: AutomationDto,
  ) {
    return this._automationService.createOrUpdateAutomation(org.id, body, id);
  }

  @Put('/:id/activate')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  changeActivation(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: AutomationActivationDto,
  ) {
    return this._automationService.changeActivation(org.id, id, body.status);
  }

  @Delete('/:id')
  @CheckPolicies([AuthorizationActions.Create, Sections.ADMIN])
  deleteAutomation(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
  ) {
    return this._automationService.deleteAutomation(org.id, id);
  }
}
