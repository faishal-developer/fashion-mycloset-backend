export type ConfigurationVersionState = 'draft' | 'published' | 'superseded';

export type PropagationStatus = 'current' | 'propagating' | 'failed';

export interface LocalizedText {
  readonly bn?: string;
  readonly en?: string;
}

export type HomepageSectionType =
  | 'hero'
  | 'primary_categories'
  | 'campaign'
  | 'new_arrivals'
  | 'trending'
  | 'bestsellers'
  | 'offers'
  | 'recommendations'
  | 'testimonials'
  | 'recently_viewed'
  | 'trust'
  | 'custom_collection';

export type HomepageTargetKind =
  'product' | 'category' | 'collection' | 'review';

export interface HomepageSectionPresentation {
  readonly columns?: number;
  readonly cardLimit?: number;
  readonly alignment?: 'start' | 'center';
}

export interface HomepageTargetInput {
  readonly kind: HomepageTargetKind;
  readonly targetId: string;
  readonly sortOrder: number;
}

export interface HomepageSectionInput {
  readonly sectionKey: string;
  readonly type: HomepageSectionType;
  readonly title: LocalizedText;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly campaignId?: string | null;
  readonly bannerAssetId?: string | null;
  readonly presentation?: HomepageSectionPresentation;
  readonly targets?: HomepageTargetInput[];
}

export interface HomepageTargetView {
  readonly id: string;
  readonly sectionId: string;
  readonly kind: HomepageTargetKind;
  readonly targetId: string;
  readonly sortOrder: number;
}

export interface HomepageSectionView {
  readonly id: string;
  readonly configurationVersionId: string;
  readonly sectionKey: string;
  readonly type: HomepageSectionType;
  readonly title: LocalizedText;
  readonly enabled: boolean;
  readonly sortOrder: number;
  readonly campaignId: string | null;
  readonly bannerAssetId: string | null;
  readonly presentation: HomepageSectionPresentation;
  readonly targets: HomepageTargetView[];
}

export interface ConfigurationSetView {
  readonly id: string;
  readonly key: string;
  readonly schemaVersion: number;
  readonly revision: number;
  readonly publishedVersion: ConfigurationVersionView | null;
  readonly propagationStatus: PropagationStatus;
  readonly updatedAt: string;
}

export interface ConfigurationVersionView {
  readonly id: string;
  readonly setId: string;
  readonly version: number;
  readonly state: ConfigurationVersionState;
  readonly payload: Record<string, unknown>;
  readonly homepageSections?: HomepageSectionView[];
  readonly authoredByStaffId: string;
  readonly publishedByStaffId: string | null;
  readonly publishedAt: string | null;
  readonly restoredFromId: string | null;
  readonly createdAt: string;
}

export interface ConfigurationDraftInput {
  readonly schemaVersion: number;
  readonly payload: Record<string, unknown>;
  readonly homepageSections?: HomepageSectionInput[];
}

export interface CreateDraftOptions {
  readonly copyFromVersionId?: string;
}

export interface PublishVersionInput {
  readonly reason?: string;
}

export interface RestoreVersionInput {
  readonly sourceVersionId: string;
  readonly reason: string;
}

export interface PreviewOptions {
  readonly locale?: 'bn' | 'en';
  readonly viewport?: 'mobile' | 'desktop';
}

export interface ContentPreview {
  readonly key: string;
  readonly versionId: string;
  readonly sanitizedRenderData: Record<string, unknown>;
  readonly eligibilityWarnings: readonly string[];
  readonly revision: number;
}

export interface PublicationResult {
  readonly setId: string;
  readonly versionId: string;
  readonly publishedRevision: number;
  readonly publishedAt: string;
  readonly propagationStatus: PropagationStatus;
}

export interface PublicContentPage {
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly revision: number;
  readonly publishedAt: string;
}

export interface ConfigurationKeyPermissions {
  readonly view: string[];
  readonly edit: string[];
  readonly publish: string[];
}

export interface ConfigurationSchemaDefinition {
  readonly key: string;
  readonly currentSchemaVersion: number;
  readonly maxByteSize: number;
  readonly permissions: ConfigurationKeyPermissions;
  readonly defaultPayload: Record<string, unknown>;
}
