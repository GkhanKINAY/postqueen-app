import { Global, Module } from '@nestjs/common';
import { LoadToolsService } from '@gitroom/nestjs-libraries/chat/load.tools.service';
import { MastraService } from '@gitroom/nestjs-libraries/chat/mastra.service';
import { CopilotCreditsService } from '@gitroom/nestjs-libraries/chat/copilot.credits.service';
import { toolList } from '@gitroom/nestjs-libraries/chat/tools/tool.list';
import { PublicApiAllowance } from '@gitroom/nestjs-libraries/throttler/throttler.provider';

@Global()
@Module({
  providers: [
    MastraService,
    LoadToolsService,
    CopilotCreditsService,
    PublicApiAllowance,
    ...toolList,
  ],
  get exports() {
    return this.providers;
  },
})
export class ChatModule {}
