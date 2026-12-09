export type CampaignStatus =
  'draft' | 'active' | 'paused' | 'ended' | 'archived';

export type TargetKind = 'product' | 'collection' | 'category';

export interface CampaignPresentation {
  layout: 'standard' | 'focused';
  accentColor?: string;
}

export interface CreateCampaignInput {
  publicCode: string;
  name: string;
  source: string;
  medium: string;
  startsAt: string;
  creative?: string | null;
  landingPath?: string | null;
  bannerAssetId?: string | null;
  presentation?: CampaignPresentation;
  budgetMinor?: string;
  currency?: 'BDT';
  endsAt?: string | null;
  status?: CampaignStatus;
}

export interface UpdateCampaignInput {
  publicCode?: string;
  name?: string;
  source?: string;
  medium?: string;
  startsAt?: string;
  creative?: string | null;
  landingPath?: string | null;
  bannerAssetId?: string | null;
  presentation?: CampaignPresentation;
  budgetMinor?: string;
  currency?: 'BDT';
  endsAt?: string | null;
  status?: CampaignStatus;
}

export interface TargetInput {
  kind: TargetKind;
  targetId: string;
  priority?: number;
}

export interface UpdateCampaignTargetsInput {
  targets: TargetInput[];
}

export interface CampaignTargetView {
  id: string;
  campaignId: string;
  kind: TargetKind;
  targetId: string;
  priority: number;
  createdAt: string;
}

export interface CampaignView {
  id: string;
  publicCode: string;
  name: string;
  source: string;
  medium: string;
  creative: string | null;
  landingPath: string;
  bannerAssetId: string | null;
  presentation: CampaignPresentation;
  budgetMinor?: string;
  currency: string;
  startsAt: string;
  endsAt: string | null;
  status: CampaignStatus;
  revision: number;
  targets?: CampaignTargetView[];
  createdAt: string;
  updatedAt: string;
}

export interface AdminCampaignQuery {
  cursor?: string;
  limit?: number;
  status?: CampaignStatus;
  q?: string;
}
