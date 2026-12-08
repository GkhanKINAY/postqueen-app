import { PrismaRepository } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { Injectable, NotFoundException } from '@nestjs/common';
import { SignatureDto } from '@gitroom/nestjs-libraries/dtos/signature/signature.dto';

@Injectable()
export class SignatureRepository {
  constructor(private _signatures: PrismaRepository<'signatures'>) {}

  getSignaturesByOrgId(orgId: string) {
    return this._signatures.model.signatures.findMany({
      where: { organizationId: orgId, deletedAt: null },
    });
  }

  getDefaultSignature(orgId: string) {
    return this._signatures.model.signatures.findFirst({
      where: { organizationId: orgId, autoAdd: true, deletedAt: null },
    });
  }

  // With an id, the signature is updated and must be this organization's
  // and not deleted; it used to be an upsert, so an id it did not have made
  // a new signature. Without one, it is made. As webhooks.repository.ts does:
  // 404, scoped to the organization.
  async createOrUpdateSignature(
    orgId: string,
    signature: SignatureDto,
    id?: string
  ) {
    const values = {
      organizationId: orgId,
      content: signature.content,
      autoAdd: signature.autoAdd,
    };

    let updatedId = id;
    if (id) {
      const { count } = await this._signatures.model.signatures.updateMany({
        where: { id, organizationId: orgId, deletedAt: null },
        data: values,
      });
      if (!count) {
        throw new NotFoundException('Signature not found');
      }
    } else {
      ({ id: updatedId } = await this._signatures.model.signatures.create({
        data: values,
        select: { id: true },
      }));
    }

    if (values.autoAdd) {
      await this._signatures.model.signatures.updateMany({
        where: { organizationId: orgId, id: { not: updatedId } },
        data: { autoAdd: false },
      });
    }

    return { id: updatedId! };
  }

  // An unknown id used to answer 500 (P2025).
  async deleteSignature(orgId: string, id: string) {
    const { count } = await this._signatures.model.signatures.updateMany({
      where: { id, organizationId: orgId, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    if (!count) {
      throw new NotFoundException('Signature not found');
    }
    return { id };
  }
}
