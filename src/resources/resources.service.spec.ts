import { ResourcesService } from './resources.service';
import { PrismaService } from '../db/prisma.service';
import { ReasonCode } from '../common/errors';

function prismaMock() {
  return {
    dealership: { findUnique: jest.fn() },
    technician: { findMany: jest.fn().mockResolvedValue([]) },
    serviceBay: { findMany: jest.fn().mockResolvedValue([]) },
  } as unknown as PrismaService & {
    dealership: { findUnique: jest.Mock };
    technician: { findMany: jest.Mock };
    serviceBay: { findMany: jest.Mock };
  };
}

describe('ResourcesService', () => {
  let prisma: ReturnType<typeof prismaMock>;
  let service: ResourcesService;

  beforeEach(() => {
    prisma = prismaMock();
    service = new ResourcesService(prisma);
  });

  it('404s on an unknown dealership', async () => {
    prisma.dealership.findUnique.mockResolvedValue(null);
    await expect(service.getDealershipOrThrow('nope')).rejects.toMatchObject({
      reason: ReasonCode.DEALERSHIP_NOT_FOUND,
    });
  });

  it('filters technicians by dealership, skill and active flag', async () => {
    await service.findQualifiedTechnicians('d_1', 'brakes');

    expect(prisma.technician.findMany).toHaveBeenCalledWith({
      where: { dealershipId: 'd_1', active: true, skills: { has: 'brakes' } },
      orderBy: { id: 'asc' },
    });
  });

  it('excludes inactive bays', async () => {
    await service.findActiveBays('d_1');

    expect(prisma.serviceBay.findMany).toHaveBeenCalledWith({
      where: { dealershipId: 'd_1', active: true },
      orderBy: { id: 'asc' },
    });
  });
});
