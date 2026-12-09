import { Injectable, Logger } from '@nestjs/common';
import type {
  JobHandler,
  JobExecutionContext,
  JobChunkResult,
} from '../operations/jobs/job.types.js';
import { FinanceReportService } from './rep-002.finance.service.js';

export const COD_REVIEW_HANDLER_KEY = 'cod_review';

export interface CodReviewCheckpoint {
  stepIndex: number;
  processedCount: number;
  unmatchedCount: number;
  totalOutstandingMinor: string;
}

@Injectable()
export class CodReviewJobHandler implements JobHandler<CodReviewCheckpoint> {
  readonly handlerKey = COD_REVIEW_HANDLER_KEY;
  readonly version = '1.0.0';
  private readonly logger = new Logger(CodReviewJobHandler.name);

  constructor(private readonly financeReportService: FinanceReportService) {}

  async executeChunk(
    context: JobExecutionContext<CodReviewCheckpoint>,
  ): Promise<JobChunkResult<CodReviewCheckpoint>> {
    // 1. Cooperative cancellation check
    if (context.isCancellationRequested()) {
      this.logger.warn(
        `COD review job ${context.runId} cancellation requested.`,
      );
      return {
        processedCount: 0,
        skippedCount: 0,
        checkpoint: context.checkpoint ?? {
          stepIndex: 0,
          processedCount: 0,
          unmatchedCount: 0,
          totalOutstandingMinor: '0',
        },
        isFinished: false,
      };
    }

    this.logger.log(
      `Executing COD review reconciliation chunk for run ${context.runId}`,
    );

    // 2. Run reconciliation calculation over recent window
    const report = await this.financeReportService.getCodReconciliationReport({
      preset: 'today',
    });

    const unmatchedCount = report.unmatchedRows.length;
    const totalOutstandingMinor = report.outstandingMinor;

    this.logger.log(
      `COD review completed: unmatched=${unmatchedCount}, outstandingMinor=${totalOutstandingMinor}`,
    );

    return {
      processedCount: unmatchedCount,
      skippedCount: 0,
      checkpoint: {
        stepIndex: 1,
        processedCount: unmatchedCount,
        unmatchedCount,
        totalOutstandingMinor,
      },
      isFinished: true,
    };
  }
}
