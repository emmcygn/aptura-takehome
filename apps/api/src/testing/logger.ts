import { pino } from 'pino';
import type { AppLogger } from '../core/logger.js';

export const silentLogger: AppLogger = pino({ level: 'silent' });
