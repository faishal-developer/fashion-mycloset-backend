import { Injectable } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface AppVersionInfo {
  readonly version: string;
  readonly service: string;
  readonly nodeEnv: string;
  readonly gitCommit: string;
  readonly builtAt: string | null;
  readonly uptimeSeconds: number;
}

@Injectable()
export class AppService {
  getHello(): string {
    return 'Hello World!';
  }

  getVersionInfo(): AppVersionInfo {
    const cwd = process.cwd();
    let version = '0.0.0';
    let service = 'backend';
    let gitCommit = 'unknown';
    let builtAt: string | null = null;

    try {
      const pkg = JSON.parse(
        fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'),
      ) as { version?: string; name?: string };
      if (pkg.version) version = pkg.version;
      if (pkg.name) service = pkg.name;
    } catch {
      // Fallback to defaults if package.json is unreadable
    }

    try {
      const buildInfo = JSON.parse(
        fs.readFileSync(path.join(cwd, 'dist', 'build-info.json'), 'utf8'),
      ) as { version?: string; gitCommit?: string; builtAt?: string };
      if (buildInfo.version) version = buildInfo.version;
      if (buildInfo.gitCommit) gitCommit = buildInfo.gitCommit;
      if (buildInfo.builtAt) builtAt = buildInfo.builtAt;
    } catch {
      // build-info.json is optional in watch/dev mode
    }

    return {
      version,
      service,
      nodeEnv: process.env.NODE_ENV ?? 'development',
      gitCommit,
      builtAt,
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }
}
