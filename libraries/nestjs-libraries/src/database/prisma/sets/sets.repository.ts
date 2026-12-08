import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable, NotFoundException } from '@nestjs/common';
import { SetsDto } from '@gitroom/nestjs-libraries/dtos/sets/sets.dto';

@Injectable()
export class SetsRepository {
  constructor(private _sets: PrismaRepository<'sets'>) {}

  getTotal(orgId: string) {
    return this._sets.model.sets.count({
      where: {
        organizationId: orgId,
      },
    });
  }

  getSets(orgId: string) {
    return this._sets.model.sets.findMany({
      where: {
        organizationId: orgId,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
  }

  // Both of these used to answer 500 for an id the organization does not
  // have (Prisma raises P2025 for a `where` that matches nothing), and saving
  // with such an id created a set under it. As webhooks.repository.ts does:
  // 404, scoped to the organization.
  async deleteSet(orgId: string, id: string) {
    const { count } = await this._sets.model.sets.deleteMany({
      where: {
        id,
        organizationId: orgId,
      },
    });
    if (!count) {
      throw new NotFoundException('Set not found');
    }
    return { id };
  }

  // With an id, the set is updated and must exist; without one, it is made.
  async createSet(orgId: string, body: SetsDto) {
    if (!body.id) {
      const { id } = await this._sets.model.sets.create({
        data: {
          organizationId: orgId,
          name: body.name,
          content: body.content,
        },
        select: { id: true },
      });
      return { id };
    }

    const { count } = await this._sets.model.sets.updateMany({
      where: {
        id: body.id,
        organizationId: orgId,
      },
      data: {
        name: body.name,
        content: body.content,
      },
    });
    if (!count) {
      throw new NotFoundException('Set not found');
    }
    return { id: body.id };
  }
}
