import { Injectable, Logger } from '@nestjs/common';
import type {
  JobHandler,
  JobExecutionContext,
  JobChunkResult,
} from '../operations/jobs/job.types.js';
import { RollupService } from './rollup.service.js';
import { DAILY_ROLLUP_HANDLER_KEY } from './analytics.constants.js';
import type { SourceClass } from './rollup.types.js';

export interface DailyRollupCheckpoint {
  stepIndex: number;
  sources: SourceClass[];
  windowStart: string;
  windowEnd: string;
  processedCount: number;
  completedSources: string[];
}

@Injectable()
export class DailyRollupJobHandler implements JobHandler<DailyRollupCheckpoint> {
  readonly handlerKey = DAILY_ROLLUP_HANDLER_KEY;
  readonly version = '1.0.0';
  private readonly logger = new Logger(DailyRollupJobHandler.name);

  private readonly defaultSources: SourceClass[] = [
    'order.placed',
    'financial.expenses',
    'behavioral.events',
    'behavioral.sessions',
  ];

  constructor(private readonly rollupService: RollupService) {}

  async executeChunk(
    context: JobExecutionContext<DailyRollupCheckpoint>,
  ): Promise<JobChunkResult<DailyRollupCheckpoint>> {
    // 1. Resolve or initialize checkpoint
    const checkpoint = this.resolveCheckpoint(context);

    // 2. Check for cooperative cancellation
    if (context.isCancellationRequested()) {
      this.logger.warn(
        `Daily rollup job ${context.runId} cancellation requested at step ${checkpoint.stepIndex}`,
      );
      return {
        processedCount: 0,
        skippedCount: 0,
        checkpoint,
        isFinished: false,
      };
    }

    // 3. Check if all sources completed
    if (checkpoint.stepIndex >= checkpoint.sources.length) {
      return {
        processedCount: 0,
        skippedCount: 0,
        checkpoint,
        isFinished: true,
      };
    }

    // 4. Process current source class in this chunk
    const currentSource = checkpoint.sources[checkpoint.stepIndex];
    this.logger.log(
      `Executing daily rollup chunk for source [${currentSource}] in window [${checkpoint.windowStart} - ${checkpoint.windowEnd}]`,
    );

    const result = await this.rollupService.executeRollup({
      sourceClass: currentSource,
      windowStart: checkpoint.windowStart,
      windowEnd: checkpoint.windowEnd,
      jobRunId: context.runId,
      granularity: 'day',
    });

    const nextStep = checkpoint.stepIndex + 1;
    const isFinished = nextStep >= checkpoint.sources.length;

    const nextCheckpoint: DailyRollupCheckpoint = {
      ...checkpoint,
      stepIndex: nextStep,
      processedCount: checkpoint.processedCount + result.sourceCount,
      completedSources: [...checkpoint.completedSources, currentSource],
    };

    return {
      processedCount: result.sourceCount,
      skippedCount: 0,
      checkpoint: nextCheckpoint,
      isFinished,
    };
  }

  private resolveCheckpoint(
    context: JobExecutionContext<DailyRollupCheckpoint>,
  ): DailyRollupCheckpoint {
    if (
      context.checkpoint &&
      context.checkpoint.sources &&
      context.checkpoint.windowStart
    ) {
      return context.checkpoint;
    }

    // Compute previous calendar day window (00:00:00 to 24:00:00 UTC)
    const now = new Date();
    const windowEnd = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        0,
        0,
        0,
      ),
    );
    const windowStart = new Date(windowEnd.getTime() - 24 * 60 * 60 * 1000);

    const targetStart = context.parameters?.windowStart
      ? new Date(context.parameters.windowStart as string)
      : windowStart;

    const targetEnd = context.parameters?.windowEnd
      ? new Date(context.parameters.windowEnd as string)
      : windowEnd;

    return {
      stepIndex: 0,
      sources: [...this.defaultSources],
      windowStart: targetStart.toISOString(),
      windowEnd: targetEnd.toISOString(),
      processedCount: 0,
      completedSources: [],
    };
  }
}
