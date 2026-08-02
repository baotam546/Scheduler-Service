import { CatalogService } from './catalog.service';
import { PrismaService } from '../db/prisma.service';
import { AppException, ReasonCode } from '../common/errors';

function prismaMock() {
  return {
    dealership: { findUnique: jest.fn() },
    serviceType: { findMany: jest.fn(), findUnique: jest.fn() },
  } as unknown as PrismaService & {
    dealership: { findUnique: jest.Mock };
    serviceType: { findMany: jest.Mock; findUnique: jest.Mock };
  };
}

describe('CatalogService', () => {
  let prisma: ReturnType<typeof prismaMock>;
  let service: CatalogService;

  beforeEach(() => {
    prisma = prismaMock();
    service = new CatalogService(prisma);
  });

  describe('listServiceTypes', () => {
    it('returns the dealership catalog', async () => {
      prisma.dealership.findUnique.mockResolvedValue({ id: 'd_1' });
      prisma.serviceType.findMany.mockResolvedValue([{ id: 'st_oil', durationMinutes: 30 }]);

      await expect(service.listServiceTypes('d_1')).resolves.toEqual([
        { id: 'st_oil', durationMinutes: 30 },
      ]);
      expect(prisma.serviceType.findMany).toHaveBeenCalledWith({
        where: { dealershipId: 'd_1' },
        orderBy: { name: 'asc' },
      });
    });

    it('404s on an unknown dealership rather than returning an empty list', async () => {
      prisma.dealership.findUnique.mockResolvedValue(null);

      await expect(service.listServiceTypes('nope')).rejects.toMatchObject({
        reason: ReasonCode.DEALERSHIP_NOT_FOUND,
      });
      await expect(service.listServiceTypes('nope')).rejects.toBeInstanceOf(AppException);
      expect(prisma.serviceType.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getServiceTypeOrThrow', () => {
    it('returns the service type', async () => {
      prisma.serviceType.findUnique.mockResolvedValue({ id: 'st_oil', durationMinutes: 30 });
      await expect(service.getServiceTypeOrThrow('st_oil')).resolves.toMatchObject({
        durationMinutes: 30,
      });
    });

    it('404s with SERVICE_TYPE_NOT_FOUND when missing', async () => {
      prisma.serviceType.findUnique.mockResolvedValue(null);
      await expect(service.getServiceTypeOrThrow('nope')).rejects.toMatchObject({
        reason: ReasonCode.SERVICE_TYPE_NOT_FOUND,
      });
    });
  });
});
