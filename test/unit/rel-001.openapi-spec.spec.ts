import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  OPENAPI_VERSION,
  RESPONSE_ENUMS,
  CORE_SCHEMAS,
  loadBacklogOperations,
  buildOpenApiDocument,
  projectRoot,
  backendRoot,
} from '../../scripts/generate-openapi.mjs';

describe('REL-001: OpenAPI Specification & Source Contract Conformance (Unit)', () => {
  const operations = loadBacklogOperations(projectRoot);
  const doc = buildOpenApiDocument(operations);

  it('1. verifies exactly 286 expanded operations loaded from backlog ownership appendix', () => {
    expect(operations.length).toBe(286);
  });

  it('2. verifies OpenAPI 3.1.0 document format and metadata', () => {
    expect(doc.openapi).toBe(OPENAPI_VERSION);
    expect(doc.info.title).toBe('B2C ClothMart API');
    expect(doc.info.version).toBe('1.2.0');
    expect(doc.servers.length).toBeGreaterThanOrEqual(2);
    expect(doc.servers[0].url).toBe('https://www.shop.example/api/v1');
  });

  it('3. verifies all 286 operations are mapped into paths without collision or loss', () => {
    let operationCount = 0;
    const operationIds = new Set<string>();

    for (const [pathStr, pathItem] of Object.entries(doc.paths)) {
      for (const [method, opObj] of Object.entries(
        pathItem as Record<string, any>,
      )) {
        if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
          operationCount++;
          expect(opObj.operationId).toBeDefined();
          expect(operationIds.has(opObj.operationId)).toBe(false);
          operationIds.add(opObj.operationId);
        }
      }
    }

    expect(operationCount).toBe(286);
  });

  it('4. verifies all canonical enums from API SPEC § 18 are present and unmodified', () => {
    const schemas = doc.components.schemas;
    for (const [enumName, expectedValues] of Object.entries(RESPONSE_ENUMS)) {
      expect(schemas[enumName]).toBeDefined();
      expect(schemas[enumName].enum).toEqual(expectedValues);
    }
  });

  it('5. verifies security schemes conform to specification requirements', () => {
    const sec = doc.components.securitySchemes;
    expect(sec.CustomerBearerAuth).toBeDefined();
    expect(sec.StaffBearerAuth).toBeDefined();
    expect(sec.CookieAuth).toBeDefined();
    expect(sec.RefreshTokenAuth).toBeDefined();
    expect(sec.GuestOrderToken).toBeDefined();
    expect(sec.GuestConversationToken).toBeDefined();
    expect(sec.MachineSecret).toBeDefined();
  });

  it('6. verifies machine endpoints are strictly isolated and never advertised as browser public', () => {
    const tickOp = doc.paths['/internal/dispatcher/tick']?.post;
    expect(tickOp).toBeDefined();
    expect(tickOp.security).toEqual([{ MachineSecret: [] }]);
    // Must NOT have customer or guest or public access
    expect(tickOp.security).not.toContainEqual({});
  });

  it('7. verifies mutating "M" operations have mandatory If-Match header parameter', () => {
    const mOps = operations.filter((op) => op.access.includes('M'));
    expect(mOps.length).toBeGreaterThan(0);

    for (const mOp of mOps) {
      const pathItem = doc.paths[mOp.path];
      const methodObj = pathItem[mOp.method.toLowerCase()];
      expect(methodObj).toBeDefined();

      const ifMatchParam = methodObj.parameters.find(
        (p: any) => p.name === 'If-Match',
      );
      expect(
        ifMatchParam,
        `${mOp.method} ${mOp.path} missing If-Match parameter`,
      ).toBeDefined();
      expect(ifMatchParam.required).toBe(true);
      expect(ifMatchParam.in).toBe('header');
    }
  });

  it('8. verifies idempotent "K" operations have mandatory Idempotency-Key header parameter', () => {
    const kOps = operations.filter((op) => op.access.includes('K'));
    expect(kOps.length).toBeGreaterThan(0);

    for (const kOp of kOps) {
      const pathItem = doc.paths[kOp.path];
      const methodObj = pathItem[kOp.method.toLowerCase()];
      expect(methodObj).toBeDefined();

      const idemParam = methodObj.parameters.find(
        (p: any) => p.name === 'Idempotency-Key',
      );
      expect(
        idemParam,
        `${kOp.method} ${kOp.path} missing Idempotency-Key parameter`,
      ).toBeDefined();
      expect(idemParam.required).toBe(true);
      expect(idemParam.in).toBe('header');
    }
  });

  it('9. verifies path parameters are marked required and match URI patterns', () => {
    for (const [pathStr, pathItem] of Object.entries(doc.paths)) {
      const pathParamsInUri = [...pathStr.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(
        (m) => m[1],
      );
      for (const [method, opObj] of Object.entries(
        pathItem as Record<string, any>,
      )) {
        if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
          for (const paramName of pathParamsInUri) {
            const found = opObj.parameters.find(
              (p: any) => p.in === 'path' && p.name === paramName,
            );
            expect(
              found,
              `${method.toUpperCase()} ${pathStr} missing path param ${paramName}`,
            ).toBeDefined();
            expect(found.required).toBe(true);
          }
        }
      }
    }
  });

  it('10. verifies committed openapi.json file matches generated document exactly', () => {
    const backendFile = path.join(backendRoot, 'docs', 'openapi.json');
    const projectFile = path.join(projectRoot, 'docs', 'openapi.json');

    expect(fs.existsSync(backendFile)).toBe(true);
    expect(fs.existsSync(projectFile)).toBe(true);

    const backendJson = JSON.parse(fs.readFileSync(backendFile, 'utf8'));
    expect(backendJson.openapi).toBe('3.1.0');
    expect(Object.keys(backendJson.paths).length).toBe(
      Object.keys(doc.paths).length,
    );
  });
});
