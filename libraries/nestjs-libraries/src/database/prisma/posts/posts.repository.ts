import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { withPostChannelDisplayName } from '@gitroom/nestjs-libraries/database/prisma/integrations/channel.display.name';
import { Injectable } from '@nestjs/common';
import { Post as PostBody } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';
import {
  APPROVED_SUBMIT_FOR_ORDER,
  CreationMethod,
  Post,
  State,
} from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { GetPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.dto';
import { GetPostsListDto } from '@gitroom/nestjs-libraries/dtos/posts/get.posts.list.dto';
import { SearchPostsDto } from '@gitroom/nestjs-libraries/dtos/posts/search.posts.dto';
import striptags from 'striptags';
import dayjs from 'dayjs';
import isoWeek from 'dayjs/plugin/isoWeek';
import weekOfYear from 'dayjs/plugin/weekOfYear';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import utc from 'dayjs/plugin/utc';
import { v4 as uuidv4 } from 'uuid';
import { CreateTagDto } from '@gitroom/nestjs-libraries/dtos/posts/create.tag.dto';
import { extractPostErrorMessage } from '@gitroom/helpers/utils/post.error.message';

dayjs.extend(isoWeek);
dayjs.extend(weekOfYear);
dayjs.extend(isSameOrAfter);
dayjs.extend(utc);

// The entities the editor writes, decoded in one pass so `&amp;lt;` reads
// `&lt;`, as the post shows it, and not `<`.
const SEARCH_ENTITIES: Record<string, string> = {
  gt: '>',
  lt: '<',
  amp: '&',
  nbsp: ' ',
  quot: '"',
  '#39': "'",
};

// A post's visible text, lower-cased, for the keyword search to re-check what
// the database matched. A line break or a paragraph end becomes a space, so
// the last word of one line and the first of the next do not run together.
// Every step is linear in the length of the content.
const searchableText = (content: string) =>
  striptags(content.replace(/<br\s*\/?>|<\/p\s*>/gi, ' '))
    .replace(
      /&(gt|lt|amp|nbsp|quot|#39);/gi,
      (_, entity: string) => SEARCH_ENTITIES[entity.toLowerCase()]
    )
    .toLowerCase()
    .replace(/\u0307/g, '');

@Injectable()
export class PostsRepository {
  constructor(
    private _post: PrismaRepository<'post'>,
    private _popularPosts: PrismaRepository<'popularPosts'>,
    private _comments: PrismaRepository<'comments'>,
    private _tags: PrismaRepository<'tags'>,
    private _tagsPosts: PrismaRepository<'tagsPosts'>,
    private _errors: PrismaRepository<'errors'>
  ) {}

  searchForMissingThreeHoursPosts() {
    return this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
          deletedAt: null,
        },
        publishDate: {
          gte: dayjs.utc().subtract(2, 'day').toDate(),
          lt: dayjs.utc().toDate(),
        },
        state: 'QUEUE',
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        organizationId: true,
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
        publishDate: true,
      },
    });
  }

  // Re-read by the missing-post sweep right before it starts a workflow; a
  // removed post reads as nothing.
  getPostState(id: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
        deletedAt: null,
      },
      select: {
        state: true,
      },
    });
  }

  async getOldPosts(orgId: string, date: string) {
    const posts = await this._post.model.post.findMany({
      where: {
        integration: {
          refreshNeeded: false,
          inBetweenSteps: false,
          disabled: false,
        },
        organizationId: orgId,
        publishDate: {
          lte: dayjs(date).toDate(),
        },
        deletedAt: null,
        parentPostId: null,
      },
      orderBy: {
        publishDate: 'desc',
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            customName: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
    return posts.map(withPostChannelDisplayName);
  }

  updateImages(id: string, images: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        image: images,
      },
    });
  }

  getPostUrls(orgId: string, ids: string[]) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        id: {
          in: ids,
        },
      },
      select: {
        id: true,
        releaseURL: true,
      },
    });
  }

  async getPosts(orgId: string, query: GetPostsDto) {
    // Use the provided start and end dates directly
    const startDate = dayjs.utc(query.startDate).toDate();
    const endDate = dayjs.utc(query.endDate).toDate();

    const whereBase = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      // GOTCHA: the customer filter used to be spread in below as a second
      // `integration` key, and the later key won. Filtering by customer
      // therefore dropped `deletedAt: null` and returned posts belonging to
      // channels the user had already disconnected. Merge, do not re-declare.
      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer ? { customerId: query.customer } : {}),
      },
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
      // Dated drafts belong on the Day/Week/Month grid with a Draft label
      // (same publishDate the Drafts list already shows). The Posts panel
      // still has its own getPostsList filter.
    };

    const select = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      releaseId: true,
      state: true,
      // The ERROR badge tooltips render `post.error`; without it every
      // failure in the product read "An error occurred while publishing this
      // post" while the real provider message sat unused in the row.
      error: true,
      intervalInDays: true,
      group: true,
      creationMethod: true,
      settings: true,
      // Calendar/list cards read the first image/video path. Existing column;
      // minify already passes unmapped keys through as `image`.
      image: true,
      tags: {
        where: {
          tag: {
            deletedAt: null as Date | null,
          },
        },
        select: {
          tag: true,
        },
      },
      integration: {
        select: {
          id: true,
          providerIdentifier: true,
          name: true,
          customName: true,
          picture: true,
        },
      },
    };

    // The posts of the range and the repeating posts are loaded separately, so
    // each is one range on an index that starts with organizationId
    // ([organizationId, publishDate, ...] and [organizationId, intervalInDays]).
    // As one query ("in the range OR repeating") the planner has to combine
    // two scans, and on a large organization it read every post of the
    // organization, whatever the range was. A repeating post is loaded
    // whatever its first date, and expanded into the range below.
    const [inRange, repeating] = await Promise.all([
      this._post.model.post.findMany({
        where: {
          ...whereBase,
          publishDate: {
            gte: startDate,
            lte: endDate,
          },
          intervalInDays: null,
        },
        select,
      }),
      this._post.model.post.findMany({
        where: {
          ...whereBase,
          intervalInDays: {
            not: null,
          },
        },
        select,
      }),
    ]);

    const list = [...inRange, ...repeating];

    // This runs on the request thread, so keep it linear: push into one array
    // (spreading the accumulator on every post was quadratic and blocked the
    // event loop for seconds on large orgs), and expand repeating posts only
    // inside [startDate, endDate] instead of from their first publish date.
    const rangeStart = dayjs.utc(startDate);
    const rangeEnd = dayjs.utc(endDate);
    const result: any[] = [];

    for (const post of list.map(withPostChannelDisplayName)) {
      // A non-positive interval would step backwards and never reach endDate,
      // spinning here forever. @Min(1) on the DTO stops new ones; this covers
      // any row written before that validator existed.
      if (!post.intervalInDays || post.intervalInDays < 1) {
        result.push(post);
        continue;
      }

      const firstDate = dayjs.utc(post.publishDate);
      // An invalid bound never compares as after, so the loop below would
      // not end.
      if (!rangeStart.isValid() || !rangeEnd.isValid() || !firstDate.isValid()) {
        continue;
      }
      let occurrence = firstDate;
      if (rangeStart.isAfter(firstDate)) {
        const skip = Math.ceil(
          rangeStart.diff(firstDate, 'day', true) / post.intervalInDays
        );
        occurrence = firstDate.add(skip * post.intervalInDays, 'day');
      }

      while (!occurrence.isAfter(rangeEnd)) {
        result.push({
          ...post,
          publishDate: occurrence.toDate(),
          actualDate: post.publishDate,
        });
        occurrence = occurrence.add(post.intervalInDays, 'day');
      }
    }

    return result;
  }

  /**
   * How many posts a single channel has in each state. One grouped query rather
   * than three counts, and scoped to the org so a channel id from elsewhere
   * cannot be used to read another organisation's numbers.
   */
  async countPostsByState(orgId: string, integrationId: string) {
    const rows = await this._post.model.post.groupBy({
      by: ['state'],
      where: {
        organizationId: orgId,
        integrationId,
        deletedAt: null,
      },
      _count: { _all: true },
    });

    const of = (state: State) =>
      rows.find((row) => row.state === state)?._count._all || 0;

    return {
      scheduled: of(State.QUEUE),
      draft: of(State.DRAFT),
      published: of(State.PUBLISHED),
    };
  }

  async getPostsList(orgId: string, query: GetPostsListDto) {
    const page = query.page || 0;
    const limit = query.limit || 20;
    const skip = page * limit;

    const stateFilter = query.state || 'all';
    const stateAndDate =
      stateFilter === 'scheduled'
        ? {
            state: State.QUEUE,
          }
        : stateFilter === 'draft'
        ? { state: State.DRAFT }
        : stateFilter === 'published'
        ? { state: State.PUBLISHED }
        : {
            state: {
              in: [State.QUEUE, State.DRAFT, State.PUBLISHED, State.ERROR],
            },
          };

    const orderDirection: 'asc' | 'desc' =
      query.order ||
      (stateFilter === 'published' || stateFilter === 'all' ? 'desc' : 'asc');

    const where = {
      AND: [
        {
          OR: [
            {
              organizationId: orgId,
            },
          ],
        },
      ],
      ...stateAndDate,
      // Published / Drafts / All: any publishDate so All is mixed history +
      // upcoming. Scheduled stays upcoming-only.
      ...(stateFilter === 'scheduled'
        ? { publishDate: { gte: dayjs.utc().toDate() } }
        : {}),
      deletedAt: null as Date | null,
      parentPostId: null as string | null,
      intervalInDays: null as number | null,

      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer
          ? {
              customerId: query.customer,
            }
          : {}),
        ...(query.integrations?.length
          ? {
              id: { in: query.integrations },
            }
          : {}),
      },
    };

    const [posts, total] = await Promise.all([
      this._post.model.post.findMany({
        where,
        skip,
        take: limit,
        orderBy: {
          publishDate: orderDirection,
        },
        select: {
          id: true,
          content: true,
          publishDate: true,
          releaseURL: true,
          releaseId: true,
          state: true,
          // See getPosts — the badge cannot explain itself without this.
          error: true,
          intervalInDays: true,
          group: true,
          creationMethod: true,
          image: true,
          tags: {
            where: {
              tag: {
                deletedAt: null,
              },
            },
            select: {
              tag: true,
            },
          },
          integration: {
            select: {
              id: true,
              providerIdentifier: true,
              name: true,
              customName: true,
              picture: true,
            },
          },
        },
      }),
      this._post.model.post.count({ where }),
    ]);

    return {
      posts: posts.map(withPostChannelDisplayName),
      total,
      page,
      limit,
      hasMore: skip + posts.length < total,
    };
  }

  async searchPosts(orgId: string, query: SearchPostsDto) {
    const limit = 20;
    const batch = 100;
    const rounds = 10;
    // İ lower-cases to i plus a combining dot here but matches i in the
    // database, so the dot is dropped on both sides (searchableText)
    const keywords = query.keywords.toLowerCase().replace(/\u0307/g, '');
    // \ % and _ are pattern characters in the database's contains: Prisma
    // 7.9.1 sends `ILIKE '%' || value || '%'` with no escaping of its own
    const like = (value: string) => value.replace(/[\\%_]/g, '\\$&');
    const contains = {
      contains: like(query.keywords),
      mode: 'insensitive' as const,
    };
    // the editor stores & < > as HTML entities
    const escaped = query.keywords
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    // drops matches that only hit the HTML markup of the content
    const isMatch = (p: { content?: string | null }) =>
      searchableText(p.content || '').includes(keywords);

    const filters = {
      organizationId: orgId,
      deletedAt: null as Date | null,
      ...(query.startDate || query.endDate
        ? {
            publishDate: {
              ...(query.startDate
                ? { gte: dayjs.utc(query.startDate).toDate() }
                : {}),
              ...(query.endDate
                ? { lte: dayjs.utc(query.endDate).toDate() }
                : {}),
            },
          }
        : {}),
      integration: {
        deletedAt: null as any,
        organizationId: orgId,
        ...(query.customer ? { customerId: query.customer } : {}),
        ...(query.integrations?.length
          ? { id: { in: query.integrations } }
          : {}),
      },
    };

    const matchesContent = [
      { content: contains },
      ...(escaped !== query.keywords
        ? [{ content: { ...contains, contains: like(escaped) } }]
        : []),
    ];

    // roots and their thread replies share group, integration and, normally,
    // publishDate, so ordering by them keeps the rows of one post together
    const rows = (skip: number) =>
      this._post.model.post.findMany({
        where: {
          ...filters,
          OR: matchesContent,
        },
        orderBy: [
          { publishDate: 'desc' },
          { group: 'asc' },
          { integrationId: 'asc' },
          { id: 'asc' },
        ],
        skip,
        take: batch,
        select: {
          id: true,
          publishDate: true,
          group: true,
          integrationId: true,
          content: true,
        },
      });

    const keys: { group: string; integrationId: string }[] = [];
    const seen = new Set<string>();
    let lastKey = '';
    let cursor = query.cursor || 0;
    let hasMore = true;
    let done = false;
    let first: Awaited<ReturnType<typeof rows>>[number] | undefined;
    for (let round = 0; round < rounds && !done; round++) {
      const batchRows = await rows(cursor);
      first = first || batchRows[0];
      for (const row of batchRows) {
        const key = `${row.group}:${row.integrationId}`;
        if (keys.length === limit && key !== lastKey) {
          done = true;
          break;
        }
        cursor++;
        if (!seen.has(key) && isMatch(row)) {
          seen.add(key);
          lastKey = key;
          keys.push({ group: row.group, integrationId: row.integrationId! });
        }
      }
      if (!done && batchRows.length < batch) {
        hasMore = false;
        done = true;
      }
    }

    // Moving a post changes the date of its first row only, so its replies
    // can sit far from it in this order. A post with a matching row before
    // this page's first row was listed on an earlier page.
    const listed =
      first && query.cursor && keys.length
        ? await this._post.model.post.findMany({
            where: {
              ...filters,
              AND: [
                { OR: keys },
                { OR: matchesContent },
                {
                  OR: [
                    { publishDate: { gt: first.publishDate } },
                    {
                      publishDate: first.publishDate,
                      group: { lt: first.group },
                    },
                    {
                      publishDate: first.publishDate,
                      group: first.group,
                      integrationId: { lt: first.integrationId! },
                    },
                    {
                      publishDate: first.publishDate,
                      group: first.group,
                      integrationId: first.integrationId,
                      id: { lt: first.id },
                    },
                  ],
                },
              ],
            },
            select: {
              group: true,
              integrationId: true,
              content: true,
            },
          })
        : [];
    const earlier = new Set(
      listed.filter(isMatch).map((row) => `${row.group}:${row.integrationId}`)
    );
    const fresh = keys.filter(
      (k) => !earlier.has(`${k.group}:${k.integrationId}`)
    );

    const roots = fresh.length
      ? await this._post.model.post.findMany({
          where: {
            organizationId: orgId,
            deletedAt: null,
            parentPostId: null,
            // a reply in the range does not bring in a post the calendar
            // shows on a date outside it
            ...(filters.publishDate
              ? { publishDate: filters.publishDate }
              : {}),
            OR: fresh,
          },
          select: {
            id: true,
            content: true,
            publishDate: true,
            releaseURL: true,
            releaseId: true,
            state: true,
            // the same card fields getPosts gives the calendar
            error: true,
            intervalInDays: true,
            group: true,
            integrationId: true,
            creationMethod: true,
            settings: true,
            image: true,
            tags: {
              where: {
                tag: {
                  deletedAt: null,
                },
              },
              select: {
                tag: true,
              },
            },
            integration: {
              select: {
                id: true,
                providerIdentifier: true,
                name: true,
                customName: true,
                picture: true,
              },
            },
          },
        })
      : [];

    const posts = fresh
      .map((k) =>
        roots.find(
          (p) => p.group === k.group && p.integrationId === k.integrationId
        )
      )
      .filter((p): p is NonNullable<typeof p> => !!p)
      .map(withPostChannelDisplayName);

    return { posts, hasMore, cursor };
  }

  async deletePost(orgId: string, group: string) {
    await this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    return this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        group,
        parentPostId: null,
      },
      select: {
        id: true,
      },
    });
  }

  getRootPostByGroup(orgId: string, group: string) {
    return this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        group,
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        state: true,
        intervalInDays: true,
        releaseId: true,
      },
    });
  }

  // Every row of the group carries the interval (createOrUpdatePost writes it
  // on the thread's parts too), so all of them are cleared, not just the root
  // the workflow reads.
  stopRepeat(orgId: string, group: string) {
    return this._post.model.post.updateMany({
      where: {
        organizationId: orgId,
        group,
        deletedAt: null,
      },
      data: {
        intervalInDays: null,
      },
    });
  }

  getPostsByGroup(orgId: string, group: string) {
    return this._post.model.post.findMany({
      where: {
        group,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        // The group is sent to the browser as it is (GET /posts/group/:group),
        // so the channel comes without what it signs in with.
        integration: {
          omit: {
            token: true,
            refreshToken: true,
            customInstanceDetails: true,
          },
        },
        tags: {
          where: {
            tag: {
              deletedAt: null,
            },
          },
          select: {
            tag: true,
          },
        },
      },
    });
  }

  // The other channels of the post `exceptGroup` belongs to: the posts saved
  // together with it, as getPostsByGroup loads one, without the tokens.
  getPostsByBatch(orgId: string, batchId: string, exceptGroup: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        batchId,
        group: {
          not: exceptGroup,
        },
        deletedAt: null,
        integration: {
          deletedAt: null,
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
      include: {
        integration: {
          omit: {
            token: true,
            refreshToken: true,
            customInstanceDetails: true,
          },
        },
        tags: {
          where: {
            tag: {
              deletedAt: null,
            },
          },
          select: {
            tag: true,
          },
        },
      },
    });
  }

  // `forBrowser` leaves out what the channel signs in with. GET /posts/:id
  // answered with the post's whole channel row, decrypted tokens included.
  // Publishing and the workflows read the same post without it and still need
  // them, so the default stays as it was.
  getPost(
    id: string,
    includeIntegration = false,
    orgId?: string,
    isFirst?: boolean,
    forBrowser = false
  ) {
    return this._post.model.post.findUnique({
      where: {
        id,
        ...(orgId ? { organizationId: orgId } : {}),
        deletedAt: null,
      },
      include: {
        ...(includeIntegration
          ? {
              integration: {
                omit: {
                  token: forBrowser,
                  refreshToken: forBrowser,
                  customInstanceDetails: forBrowser,
                },
              },
              tags: {
                where: {
                  tag: {
                    deletedAt: null,
                  },
                },
                select: {
                  tag: true,
                },
              },
            }
          : {}),
        childrenPost: true,
      },
    });
  }

  updatePost(id: string, postId: string, releaseURL: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        state: 'PUBLISHED',
        releaseURL,
        releaseId: postId,
        // When the platform confirmed it; publishDate is when it was due.
        publishedAt: new Date(),
        // The publish settled, so the run that claimed it lets go.
        publishClaim: null,
        // Live now: the failure an earlier attempt of the run wrote ("we are
        // trying again") no longer says anything about it.
        error: null,
      },
    });
  }

  /** The post behind a publish notice: whether it wants one, and what it said. */
  // Names the channel in the "published" email, so the name the user sees.
  async getPublishedByReleaseUrl(orgId: string, releaseURL: string) {
    const post = await this._post.model.post.findFirst({
      where: {
        organizationId: orgId,
        releaseURL,
        deletedAt: null,
      },
      select: {
        settings: true,
        content: true,
        integration: {
          select: {
            name: true,
            customName: true,
            providerIdentifier: true,
          },
        },
      },
    });
    return post && withPostChannelDisplayName(post);
  }

  /**
   * The claim a publishing run takes before it acts on a post (post workflow
   * v1.0.9). One conditional write, so two runs can never both hold it; the
   * run that already holds it gets it again, which keeps retries safe.
   *
   * `anyState` is for repeat runs, which publish a post that is already
   * PUBLISHED. Every other run needs it still in QUEUE — the re-check after the
   * scheduling sleep that v1.0.8 never made.
   */
  async claimPost(id: string, claimant: string, anyState: boolean) {
    const { count } = await this._post.model.post.updateMany({
      where: {
        id,
        deletedAt: null,
        OR: [{ publishClaim: null }, { publishClaim: claimant }],
        ...(anyState ? {} : { state: 'QUEUE' as const }),
      },
      data: {
        publishClaim: claimant,
      },
    });

    return count > 0;
  }

  getPublishClaim(id: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
      },
      select: {
        state: true,
        deletedAt: true,
        publishClaim: true,
      },
    });
  }

  updateResolvedRelease(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL: string
  ) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
      },
      data: {
        releaseId,
        releaseURL,
      },
    });
  }

  updateReleaseId(
    id: string,
    orgId: string,
    releaseId: string,
    releaseURL?: string
  ) {
    return this._post.model.post.update({
      where: {
        id,
        organizationId: orgId,
        releaseId: 'missing',
      },
      data: {
        releaseId: String(releaseId),
        ...(releaseURL ? { releaseURL } : {}),
      },
    });
  }

  // `reason` replaces the line shown to the user when the caller knows
  // better than the error's own text; the Errors row keeps the original.
  async changeState(
    id: string,
    state: State,
    err?: any,
    body?: any,
    reason?: string
  ) {
    const update = await this._post.model.post.update({
      where: {
        id,
      },
      data: {
        state,
        // A readable line, not the serialized failure: this column is selected
        // by the list queries and rendered into the error tooltip, so the raw
        // object put a multi-KB blob with internal stack traces in front of
        // every org member. The Errors row below still keeps the full object.
        ...(err ? { error: reason || extractPostErrorMessage(err) } : {}),
        // Queued again, a post leaves its last failure behind (see
        // createOrUpdatePost)
        ...(state === 'QUEUE' ? { error: null } : {}),
        // A failure settles the publish too. Any other change leaves the
        // claim alone: re-queueing a post mid-publish must not free it for a
        // second run while the first may still reach the platform.
        ...(state === 'ERROR' ? { publishClaim: null } : {}),
      },
      include: {
        integration: {
          select: {
            providerIdentifier: true,
          },
        },
      },
    });

    if (state === 'ERROR' && err && body) {
      try {
        await this._errors.model.errors.create({
          data: {
            message: typeof err === 'string' ? err : JSON.stringify(err),
            organizationId: update.organizationId,
            platform: update.integration.providerIdentifier,
            postId: update.id,
            // The body is the post list the workflow was publishing, and each
            // post carries its whole channel row. Keep the posts, not the
            // channel's credentials.
            body:
              typeof body === 'string'
                ? body
                : JSON.stringify(body, (key, value) =>
                    ['token', 'refreshToken', 'customInstanceDetails'].includes(
                      key
                    )
                      ? undefined
                      : value
                  ),
          },
        });
      } catch (err) {}
    }

    return update;
  }

  /** QUEUE → DRAFT for panel unschedule; clears release metadata like schedule path. */
  async setPostDraft(id: string) {
    return this._post.model.post.update({
      where: { id },
      data: {
        state: 'DRAFT',
        releaseId: null,
        releaseURL: null,
        publishedAt: null,
      },
    });
  }

  getErrorsByPostIds(postIds: string[]) {
    return this._errors.model.errors.findMany({
      where: {
        postId: { in: postIds },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async changeDate(
    orgId: string,
    id: string,
    date: string,
    action: 'schedule' | 'update' = 'schedule'
  ) {
    return this._post.model.post.update({
      where: {
        organizationId: orgId,
        id,
      },
      data: {
        // `dayjs.utc`, not `dayjs`. The frontend sends a naive wall-clock
        // string in UTC ("2026-08-09T14:30:00", no offset), and bare `dayjs`
        // parses that as *local* time. It came out right only because
        // `apps/backend/src/main.ts` pins `process.env.TZ = 'UTC'` — one line,
        // in one of the two services that write posts, holding up every
        // scheduled time in the product. The orchestrator's main.ts does not
        // set it, which is why `autopost.service.ts` has to append a literal
        // 'Z'. Parsing explicitly makes the result independent of the host
        // clock instead of a property of the deployment.
        publishDate: dayjs.utc(date).toDate(),
        // schedule: always QUEUE (reschedule / republish). Drafts never take
        // this branch — PostsService.changeDate forces action 'update' so a
        // calendar drop cannot publish them.
        // update: don't change the state
        ...(action === 'schedule'
          ? {
              state: 'QUEUE',
              releaseId: null,
              releaseURL: null,
              publishedAt: null,
              error: null,
            }
          : {}),
      },
    });
  }

  countPostsFromDay(orgId: string, date: Date) {
    return this._post.model.post.count({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: date,
        },
        OR: [
          {
            deletedAt: null,
            state: {
              in: ['QUEUE'],
            },
          },
          {
            state: 'PUBLISHED',
          },
        ],
      },
    });
  }

  // Counts the posts among `ids` that belong to another organization.
  // createOrUpdatePost refuses those ids only once it is writing; this lets a
  // caller refuse them before anything is saved.
  countPostsOfOtherOrganizations(orgId: string, ids: string[]) {
    return this._post.model.post.count({
      where: {
        id: {
          in: ids,
        },
        organizationId: {
          not: orgId,
        },
      },
    });
  }

  async createOrUpdatePost(
    state: 'draft' | 'schedule' | 'now' | 'update',
    orgId: string,
    date: string,
    body: PostBody,
    tags: { value: string; label: string }[],
    creationMethod: CreationMethod,
    inter?: number,
    // An out-of-band update of an existing post (agent / MCP / public API):
    // keep the existing group instead of rotating it, so open clients
    // (calendar) holding the group stay valid, and leave alone what an edit
    // in the dashboard resets (the marketplace approval, order and message).
    // The dashboard keeps the rotate-and-sweep.
    inPlace = false,
    // Shared by the posts saved together for several channels, so opening one
    // of them in the editor brings the others.
    batchId?: string
  ) {
    const posts: Post[] = [];
    const uuid = uuidv4();
    const group = inPlace && body.group ? body.group : uuid;

    // An edited post stays in the batch it was created in, even when it is
    // saved on its own or with a group that was rotated since. Read before
    // the rows below are written and the old group is swept.
    const ids = body.value.map((value) => value.id).filter(Boolean);
    const existingBatchId =
      body.group || ids.length
        ? (
            await this._post.model.post.findFirst({
              where: {
                organizationId: orgId,
                deletedAt: null,
                batchId: {
                  not: null,
                },
                OR: [
                  ...(body.group ? [{ group: body.group }] : []),
                  ...(ids.length ? [{ id: { in: ids } }] : []),
                ],
              },
              select: {
                batchId: true,
              },
            })
          )?.batchId
        : undefined;

    for (const value of body.value) {
      // The upsert below is keyed on the id alone, and updateData() reconnects
      // the row to `orgId` — so without this check, passing another
      // organization's post id moves that post into the caller's organization
      // and overwrites its content. An id that matches nothing is fine: it
      // falls through to create, inside the caller's own organization.
      let wasPublished = false;
      if (value.id) {
        const existing = await this._post.model.post.findUnique({
          where: { id: value.id },
          select: { organizationId: true, state: true },
        });

        if (existing && existing.organizationId !== orgId) {
          throw new Error('Post not found');
        }
        wasPublished = existing?.state === 'PUBLISHED';
      }

      // Only the first post of the thread is commented on, so only it
      // carries the comment automation. Left as it is when the caller sends
      // none (PostsService.createPost checked the one it sends).
      const automation =
        !posts.length && body.automationId !== undefined
          ? { automationId: body.automationId || null }
          : {};
      const updateData = (type: 'create' | 'update') => ({
        publishDate: dayjs.utc(date).toDate(),
        integration: {
          connect: {
            id: body.integration.id,
            organizationId: orgId,
          },
        },
        ...(posts?.[posts.length - 1]?.id
          ? {
              parentPost: {
                connect: {
                  id: posts[posts.length - 1]?.id,
                },
              },
            }
          : type === 'update'
          ? {
              parentPost: {
                disconnect: true,
              },
            }
          : {}),
        content: value.content,
        delay: value.delay || 0,
        group,
        batchId: existingBatchId || batchId,
        intervalInDays: inter ? +inter : null,
        ...(type === 'update' && inPlace
          ? {}
          : { approvedSubmitForOrder: APPROVED_SUBMIT_FOR_ORDER.NO }),
        ...(type === 'create' ? { creationMethod } : {}),
        // Queued, a post leaves its last failure behind: the person chose to
        // post it again, and an old "could not confirm" must not hold it back
        // later. A draft keeps it (PostsService.guardMayBeLive). A published
        // post queued again (republish: true) leaves its last release behind
        // too, as a calendar reschedule does (changeDate): should this publish
        // fail, the old link would say it may be live and refuse a retry.
        ...(state === 'update'
          ? {}
          : state === 'draft'
          ? { state: 'DRAFT' as const }
          : {
              state: 'QUEUE' as const,
              error: null,
              ...(wasPublished
                ? { releaseId: null, releaseURL: null, publishedAt: null }
                : {}),
            }),
        image: JSON.stringify(value.image),
        settings: JSON.stringify(body.settings),
        ...automation,
        organization: {
          connect: {
            id: orgId,
          },
        },
      });

      posts.push(
        await this._post.model.post.upsert({
          where: {
            id: value.id || uuidv4(),
          },
          create: { ...updateData('create') },
          update: {
            ...updateData('update'),
            ...(inPlace
              ? {}
              : {
                  lastMessage: {
                    disconnect: true,
                  },
                  submittedForOrder: {
                    disconnect: true,
                  },
                }),
          },
        })
      );

      if (posts.length === 1) {
        await this._tagsPosts.model.tagsPosts.deleteMany({
          where: {
            post: {
              id: posts[0].id,
            },
          },
        });

        if (tags.length) {
          const tagsList = await this._tags.model.tags.findMany({
            where: {
              orgId: orgId,
              deletedAt: null,
              name: {
                in: tags.map((tag) => tag.label).filter((f) => f),
              },
            },
          });

          if (tagsList.length) {
            await this._post.model.post.update({
              where: {
                id: posts[posts.length - 1].id,
              },
              data: {
                tags: {
                  createMany: {
                    data: tagsList.map((tag) => ({
                      tagId: tag.id,
                    })),
                  },
                },
              },
            });
          }
        }
      }
    }

    const previousPost = body.group
      ? (
          await this._post.model.post.findFirst({
            where: {
              organizationId: orgId,
              group: body.group,
              deletedAt: null,
              parentPostId: null,
            },
            select: {
              id: true,
            },
          })
        )?.id!
      : undefined;

    if (body.group && !inPlace) {
      await this._post.model.post.updateMany({
        where: {
          // `group` comes straight from the request body. Without this filter
          // any caller could soft-delete every post in another organization's
          // group. deletePost() a few hundred lines up already scopes the same
          // way; this call site simply missed it.
          organizationId: orgId,
          group: body.group,
          deletedAt: null,
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    // inPlace: the updated rows still carry the old group, so sweep only the
    // rows dropped from it (removed comments) by id instead of by group.
    if (body.group && inPlace) {
      await this._post.model.post.updateMany({
        where: {
          // Like the sweep above: `group` comes from the request.
          organizationId: orgId,
          group: body.group,
          deletedAt: null,
          id: {
            notIn: posts.map((p) => p.id),
          },
        },
        data: {
          parentPostId: null,
          deletedAt: new Date(),
        },
      });
    }

    return { previousPost, posts };
  }

  async submit(id: string, order: string, buyerOrganizationId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        submittedForOrderId: order,
        approvedSubmitForOrder: 'WAITING_CONFIRMATION',
        submittedForOrganizationId: buyerOrganizationId,
      },
      select: {
        id: true,
        description: true,
        submittedForOrder: {
          select: {
            messageGroupId: true,
          },
        },
      },
    });
  }

  updateMessage(id: string, messageId: string) {
    return this._post.model.post.update({
      where: {
        id,
      },
      data: {
        lastMessageId: messageId,
      },
    });
  }

  getPostById(id: string, org?: string) {
    return this._post.model.post.findUnique({
      where: {
        id,
        ...(org ? { organizationId: org } : {}),
      },
      include: {
        integration: true,
        submittedForOrder: {
          include: {
            posts: {
              where: {
                state: 'PUBLISHED',
              },
            },
            ordersItems: true,
            seller: {
              select: {
                id: true,
                account: true,
              },
            },
          },
        },
      },
    });
  }

  private get postTimelineSelect() {
    return {
      id: true,
      state: true,
      publishDate: true,
      createdAt: true,
      updatedAt: true,
      deletedAt: true,
      releaseId: true,
      releaseURL: true,
      error: true,
      creationMethod: true,
      group: true,
      parentPostId: true,
    } as const;
  }

  async getPostTimeline(id: string, org: string) {
    const post = await this._post.model.post.findFirst({
      where: {
        id,
        organizationId: org,
      },
      select: {
        ...this.postTimelineSelect,
        integration: {
          select: {
            id: true,
            name: true,
            customName: true,
            providerIdentifier: true,
            disabled: true,
            refreshNeeded: true,
            deletedAt: true,
          },
        },
        childrenPost: {
          select: this.postTimelineSelect,
          orderBy: { publishDate: 'asc' as const },
        },
        errors: {
          select: {
            id: true,
            platform: true,
            message: true,
            body: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' as const },
        },
      },
    });
    return post && withPostChannelDisplayName(post);
  }

  findAllExistingCategories() {
    return this._popularPosts.model.popularPosts.findMany({
      select: {
        category: true,
      },
      distinct: ['category'],
    });
  }

  findAllExistingTopicsOfCategory(category: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
      },
      select: {
        topic: true,
      },
      distinct: ['topic'],
    });
  }

  findPopularPosts(category: string, topic?: string) {
    return this._popularPosts.model.popularPosts.findMany({
      where: {
        category,
        ...(topic ? { topic } : {}),
      },
      select: {
        content: true,
        hook: true,
      },
    });
  }

  createPopularPosts(post: {
    category: string;
    topic: string;
    content: string;
    hook: string;
  }) {
    return this._popularPosts.model.popularPosts.create({
      data: {
        category: 'category',
        topic: 'topic',
        content: 'content',
        hook: 'hook',
      },
    });
  }

  async getPostsCountsByDates(
    orgId: string,
    times: number[],
    date: dayjs.Dayjs
  ) {
    const dates = await this._post.model.post.findMany({
      where: {
        deletedAt: null,
        organizationId: orgId,
        publishDate: {
          in: times.map((time) => {
            return date.clone().add(time, 'minutes').toDate();
          }),
        },
      },
    });

    return times.filter(
      (time) =>
        date.clone().add(time, 'minutes').isAfter(dayjs.utc()) &&
        !dates.find((dateFind) => {
          return (
            dayjs
              .utc(dateFind.publishDate)
              .diff(date.clone().startOf('day'), 'minutes') == time
          );
        })
    );
  }

  getCommentsForPosts(postIds: string[]) {
    return this._comments.model.comments.findMany({
      where: {
        postId: {
          in: postIds,
        },
        deletedAt: null,
      },
      include: {
        user: {
          select: {
            name: true,
            lastName: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
  }

  getCommentById(id: string) {
    return this._comments.model.comments.findFirst({
      where: {
        id,
        deletedAt: null,
      },
      include: {
        post: {
          select: {
            id: true,
            organizationId: true,
          },
        },
      },
    });
  }

  setCommentResolved(id: string, resolvedAt: Date | null) {
    return this._comments.model.comments.update({
      where: {
        id,
      },
      data: {
        resolvedAt,
      },
    });
  }

  // A root comment goes with its replies: they only render under it.
  deleteCommentThread(id: string) {
    return this._comments.model.comments.updateMany({
      where: {
        OR: [{ id }, { parentId: id }],
        deletedAt: null,
      },
      data: {
        deletedAt: new Date(),
      },
    });
  }

  getAnchoredCommentsForPost(postId: string) {
    return this._comments.model.comments.findMany({
      where: {
        postId,
        deletedAt: null,
        anchorStart: {
          not: null,
        },
      },
    });
  }

  detachAnchorsForPost(postId: string, ids: string[]) {
    return this._comments.model.comments.updateMany({
      where: {
        postId,
        id: {
          in: ids,
        },
      },
      data: {
        anchorStart: null,
        anchorEnd: null,
      },
    });
  }

  async getTags(orgId: string) {
    return this._tags.model.tags.findMany({
      where: {
        orgId,
        deletedAt: null,
      },
    });
  }

  createTag(orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.create({
      data: {
        orgId,
        name: body.name,
        color: body.color,
      },
    });
  }

  editTag(id: string, orgId: string, body: CreateTagDto) {
    return this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        name: body.name,
        color: body.color,
      },
    });
  }

  async deleteTag(id: string, orgId: string) {
    const tag = await this._tags.model.tags.update({
      where: {
        id,
        orgId,
      },
      data: {
        deletedAt: new Date(),
      },
    });

    await this._tagsPosts.model.tagsPosts.deleteMany({
      where: {
        tagId: tag.id,
      },
    });

    return tag;
  }

  async createComment(
    orgId: string,
    userId: string | null,
    postId: string,
    content: string,
    extra: {
      displayName?: string;
      parentId?: string;
      anchorStart?: number;
      anchorEnd?: number;
      anchorQuote?: string;
    } = {}
  ) {
    const post = await this._post.model.post.findFirst({
      where: {
        id: postId,
        organizationId: orgId,
        deletedAt: null,
      },
      select: { id: true },
    });

    if (!post) {
      throw new Error('Post not found');
    }

    return this._comments.model.comments.create({
      data: {
        organizationId: orgId,
        userId,
        postId,
        content,
        displayName: extra.displayName ?? null,
        parentId: extra.parentId ?? null,
        anchorStart: extra.anchorStart ?? null,
        anchorEnd: extra.anchorEnd ?? null,
        anchorQuote: extra.anchorQuote ?? null,
      },
    });
  }

  async getPostByForWebhookId(
    postId: string,
    orgId: string,
    integrationId: string
  ) {
    // The only caller is sendWebhooks, which is handed `postsResults[0].postId`
    // — the id the PLATFORM returned, the same value updatePost stores in
    // releaseId. A caller holding a real Post.id still resolves, first.
    //
    // `organizationId` and `integrationId` are NOT optional here. `releaseId`
    // is whatever the platform handed back, and for Telegram / Lemmy /
    // WordPress / Dev.to / VK that is a small per-account integer with no
    // uniqueness constraint. Without the org filter two tenants on one install
    // collide and each other's post content, release URL and channel name get
    // POSTed to the wrong webhook endpoint; without the integration filter the
    // same collision happens between two providers inside one org.
    const where = {
      organizationId: orgId,
      integrationId,
      deletedAt: null,
      parentPostId: null,
    };
    const select = {
      id: true,
      content: true,
      publishDate: true,
      releaseURL: true,
      state: true,
      integration: {
        select: {
          id: true,
          name: true,
          providerIdentifier: true,
          picture: true,
          type: true,
        },
      },
    };

    const posts = await this._post.model.post.findMany({
      where: { ...where, id: postId },
      select,
    });
    if (posts.length) {
      return posts;
    }

    // Even inside one channel a platform can hand an id out twice (a
    // repeating post, an id reused after a delete): the post just published
    // is the one updated last, and the delivery carries only that one, as
    // upstream sends it.
    return this._post.model.post.findMany({
      where: { ...where, releaseId: postId },
      orderBy: { updatedAt: 'desc' },
      take: 1,
      select,
    });
  }

  async getPostsSince(orgId: string, since: string) {
    return this._post.model.post.findMany({
      where: {
        organizationId: orgId,
        publishDate: {
          gte: new Date(since),
        },
        deletedAt: null,
        parentPostId: null,
      },
      select: {
        id: true,
        content: true,
        publishDate: true,
        releaseURL: true,
        state: true,
        integration: {
          select: {
            id: true,
            name: true,
            providerIdentifier: true,
            picture: true,
            type: true,
          },
        },
      },
    });
  }
}
