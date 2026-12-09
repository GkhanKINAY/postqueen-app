import { Global, Module } from '@nestjs/common';
import { DatabaseModule } from '@gitroom/nestjs-libraries/database/prisma/database.module';
import { ApiModule } from '@gitroom/backend/api/api.module';
import { APP_GUARD } from '@nestjs/core';
import { PoliciesGuard } from '@gitroom/backend/services/auth/permissions/permissions.guard';
import { PublicApiModule } from '@gitroom/backend/public-api/public.api.module';
import { ThrottlerBehindProxyGuard } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { ThrottlerModule } from '@nestjs/throttler';
import { AgentModule } from '@gitroom/nestjs-libraries/agent/agent.module';
import { ThirdPartyModule } from '@gitroom/nestjs-libraries/3rdparties/thirdparty.module';
import { VideoModule } from '@gitroom/nestjs-libraries/videos/video.module';
import { SentryModule } from '@sentry/nestjs/setup';
import { FILTER } from '@gitroom/nestjs-libraries/sentry/sentry.exception';
import { ChatModule } from '@gitroom/nestjs-libraries/chat/chat.module';
import { getTemporalModule } from '@gitroom/nestjs-libraries/temporal/temporal.module';
import { TemporalRegisterMissingSearchAttributesModule } from '@gitroom/nestjs-libraries/temporal/temporal.register';
import { InfiniteWorkflowRegisterModule } from '@gitroom/nestjs-libraries/temporal/infinite.workflow.register';
import { PreviousUploadUrlsModule } from '@gitroom/nestjs-libraries/upload/previous.upload.urls';
import {
  MemoryThrottlerStorage,
  RedisThrottlerStorage,
} from '@gitroom/nestjs-libraries/throttler/throttler.storage';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

@Global()
@Module({
  imports: [
    SentryModule.forRoot(),
    DatabaseModule,
    ApiModule,
    PublicApiModule,
    AgentModule,
    ThirdPartyModule,
    VideoModule,
    ChatModule,
    getTemporalModule(false),
    TemporalRegisterMissingSearchAttributesModule,
    InfiniteWorkflowRegisterModule,
    PreviousUploadUrlsModule,
    ThrottlerModule.forRoot({
      throttlers: [
        {
          ttl: 3600000,
          // 30 unless set, as .env.example and the compose file have it
          limit: process.env.API_LIMIT ? Number(process.env.API_LIMIT) : 30,
        },
      ],
      // Redis only when there is a real one. Without REDIS_URL, `ioRedis` is
      // the MockRedis in redis.service.ts, which implements get/set/del and
      // nothing else — and this storage runs `redis.call('eval', …)`, so every
      // upload and every public-API post answered 500 on an install that had
      // not set one. The memory storage counts per process: right for a single
      // node, and the same trade AbuseGuardService already makes for the same
      // reason. Both can give a hit back (ThrottlerRefundInterceptor).
      storage: process.env.REDIS_URL
        ? new RedisThrottlerStorage(ioRedis)
        : new MemoryThrottlerStorage(),
    }),
  ],
  controllers: [],
  providers: [
    FILTER,
    {
      provide: APP_GUARD,
      useClass: ThrottlerBehindProxyGuard,
    },
    {
      provide: APP_GUARD,
      useClass: PoliciesGuard,
    },
  ],
  exports: [
    DatabaseModule,
    ApiModule,
    PublicApiModule,
    AgentModule,
    ThrottlerModule,
    ChatModule,
  ],
})
export class AppModule {}
