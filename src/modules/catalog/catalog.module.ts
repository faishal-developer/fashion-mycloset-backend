import { Module } from '@nestjs/common';
import { PlatformModule } from '../platform/platform.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { OperationsModule } from '../operations/operations.module.js';
import { CategoryService } from './category.service.js';
import {
  CategoryPublicController,
  CategoryAdminController,
} from './category.controller.js';
import { BrandService } from './brand.service.js';
import {
  BrandPublicController,
  BrandAdminController,
} from './brand.controller.js';
import { CollectionService } from './collection.service.js';
import {
  CollectionPublicController,
  CollectionAdminController,
} from './collection.controller.js';
import { TagService } from './tag.service.js';
import { TagAdminController, TagPublicController } from './tag.controller.js';
import { ProductLinksService } from './product-links.service.js';
import { ProductLinksAdminController } from './product-links.controller.js';
import { ProductService } from './product.service.js';
import { ProductAdminController } from './product.controller.js';
import {
  ProductPublicController,
  ProductFiltersPublicController,
} from './product-public.controller.js';
import { VariantService } from './variant.service.js';
import {
  ProductVariantsAdminController,
  VariantAdminController,
} from './variant.controller.js';
import { UrlRedirectService } from './url-redirect.service.js';
import { UrlRedirectAdminController } from './url-redirect.controller.js';
import { StorefrontResolvePathController } from './resolve-path.controller.js';
import { SitemapReconciliationHandler } from './sitemap.handler.js';
import { PrivacyModule } from '../privacy/privacy.module.js';
import {
  ProductCardsPublicController,
  CustomerRecommendationsController,
} from './product-cards.controller.js';

@Module({
  imports: [PlatformModule, IdentityModule, OperationsModule, PrivacyModule],
  controllers: [
    CategoryPublicController,
    CategoryAdminController,
    BrandPublicController,
    BrandAdminController,
    CollectionPublicController,
    CollectionAdminController,
    TagAdminController,
    TagPublicController,
    ProductLinksAdminController,
    ProductAdminController,
    ProductPublicController,
    ProductFiltersPublicController,
    ProductVariantsAdminController,
    VariantAdminController,
    UrlRedirectAdminController,
    StorefrontResolvePathController,
    ProductCardsPublicController,
    CustomerRecommendationsController,
  ],
  providers: [
    CategoryService,
    BrandService,
    CollectionService,
    TagService,
    ProductLinksService,
    ProductService,
    VariantService,
    UrlRedirectService,
    SitemapReconciliationHandler,
  ],
  exports: [
    CategoryService,
    BrandService,
    CollectionService,
    TagService,
    ProductLinksService,
    ProductService,
    VariantService,
    UrlRedirectService,
    SitemapReconciliationHandler,
  ],
})
export class CatalogModule {}
