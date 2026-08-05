import { Injectable } from '@nestjs/common';
import { Customer, Vehicle } from '@prisma/client';
import { PrismaService } from '../db/prisma.service';
import { NotFoundError, ReasonCode } from '../common/errors';

/**
 * Read-only customer directory.
 *
 * Booking validates the customer/vehicle pair itself and does not go through
 * here — this exists so a client UI can offer "which of your vehicles?" instead
 * of asking a human to type `v_maria_civic`, and so the 422
 * VEHICLE_NOT_OWNED_BY_CUSTOMER case becomes unreachable through the happy path
 * rather than merely handled.
 */
@Injectable()
export class CustomersService {
  constructor(private readonly prisma: PrismaService) {}

  listCustomers(): Promise<Customer[]> {
    return this.prisma.customer.findMany({ orderBy: { name: 'asc' } });
  }

  async getCustomerOrThrow(id: string): Promise<Customer> {
    const customer = await this.prisma.customer.findUnique({ where: { id } });
    if (!customer) {
      throw new NotFoundError(ReasonCode.CUSTOMER_NOT_FOUND, `Customer '${id}' not found`);
    }
    return customer;
  }

  async listVehicles(customerId: string): Promise<Vehicle[]> {
    await this.getCustomerOrThrow(customerId);
    return this.prisma.vehicle.findMany({
      where: { customerId },
      orderBy: [{ make: 'asc' }, { model: 'asc' }],
    });
  }
}
