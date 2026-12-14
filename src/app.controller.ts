import { Controller, Get } from '@nestjs/common';
import { AppService, type AppVersionInfo } from './app.service.js';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('version')
  getVersion(): AppVersionInfo {
    return this.appService.getVersionInfo();
  }
}
