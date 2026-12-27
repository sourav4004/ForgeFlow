export {
  extractDocumentPages,
  normalizeExtractedText,
  DocumentExtractionError,
  type ExtractedDocumentPage,
  type ExtractedDocumentResult,
} from './document-extractor.js';

export {
  chunkDocumentPages,
  computeDeterministicChunkId,
  type DocumentChunkingOptions,
  type ChunkedDocumentSegment,
} from './document-chunker.js';

export {
  DEFAULT_INGESTION_QUEUE_NAME,
  DEFAULT_MAX_RECOVERY_CYCLES,
  DOCUMENT_INGESTION_JOB_NAME,
  DOCUMENT_INGESTION_JOB_SCHEMA_VERSION,
  DEFAULT_DOCUMENT_INGESTION_JOB_OPTIONS,
  DEFAULT_DOCUMENT_RECOVERY_JOB_OPTIONS,
  buildDocumentIngestionJobData,
  parseDocumentIngestionJobData,
  buildDocumentIngestionBullMqJobId,
  buildDocumentRecoveryBullMqJobId,
  buildDocumentRecoveryJobData,
  isDocumentRecoveryJobId,
  scheduleExpiredDocumentRecovery,
  type DocumentIngestionQueueJobData,
  type DocumentRecoveryQueueLike,
  type DocumentRecoveryRepositoryLike,
  type ScheduleDocumentRecoveryResult,
  type ScheduleExpiredDocumentRecoveryParams,
} from './document-ingestion-queue.js';

export {
  DocumentIngestionOutboxRelay,
  type DocumentIngestionQueueDispatcher,
  type DocumentIngestionOutboxRelayDependencies,
} from './document-ingestion-relay.js';

export {
  DocumentDatabaseError,
  DocumentFinalizationError,
  DocumentIngestionProcessor,
  DocumentIngestionQueueWorker,
  DocumentRecoveryDeferredError,
  processDocumentIngestionJob,
  resolveIsFinalBullMqAttempt,
  sanitizeWorkerQueueError,
  type DocumentIngestionProcessorDependencies,
  type DocumentIngestionOutcome,
  type DocumentIngestionQueueWorkerOptions,
  type ProcessDocumentOptions,
} from './document-ingestion-processor.js';
