import { Controller, Get, Param } from '@nestjs/common';
import { CustomersService } from './customers.service';

@Controller('customers')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get()
  async list() {
    const customers = await this.customers.listCustomers();
    return {
      customers: customers.map((c) => ({
        id: c.id,
        name: c.name,
        email: c.email,
        phone: c.phone,
      })),
    };
  }

  @Get(':customerId')
  async get(@Param('customerId') customerId: string) {
    const customer = await this.customers.getCustomerOrThrow(customerId);
    return {
      id: customer.id,
      name: customer.name,
      email: customer.email,
      phone: customer.phone,
    };
  }

  @Get(':customerId/vehicles')
  async vehicles(@Param('customerId') customerId: string) {
    const vehicles = await this.customers.listVehicles(customerId);
    return {
      customerId,
      vehicles: vehicles.map((v) => ({
        id: v.id,
        vin: v.vin,
        make: v.make,
        model: v.model,
        year: v.year,
      })),
    };
  }
}
