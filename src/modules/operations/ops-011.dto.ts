export class RunRestoreDrillDto {
  targetDatabaseUri?: string;
  pausedSideEffects?: string[];
  reason?: string;
}
