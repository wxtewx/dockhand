/**
 * Build Cache Prune Task
 *
 * Handles scheduled pruning of Docker build cache per environment.
 */

import type { ScheduleTrigger, BuildCachePruneSettings } from '../../db';
import {
	getBuildCachePruneSettings,
	setBuildCachePruneSettings,
	getEnvironment,
	createScheduleExecution,
	updateScheduleExecution,
	appendScheduleExecutionLog
} from '../../db';
import { pruneBuildCache } from '../../docker';
import { invalidateDiskUsage } from '../../disk-usage-cache';
import { sendEventNotification } from '../../notifications';

/**
 * System job ID for build cache prune (offset from the other system jobs:
 * image prune uses 100).
 */
export const SYSTEM_BUILD_CACHE_PRUNE_BASE_ID = 110;

function formatBytes(bytes: number): string {
	if (bytes === 0) return '0 B';
	const k = 1024;
	const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * Execute build cache prune for an environment.
 */
export async function runBuildCachePrune(
	envId: number,
	triggeredBy: ScheduleTrigger
): Promise<void> {
	const startTime = Date.now();

	const env = await getEnvironment(envId);
	if (!env) {
		console.error(`[构建缓存清理] 环境 ${envId} 未找到`);
		return;
	}

	const settings = await getBuildCachePruneSettings(envId);
	if (!settings) {
		console.error(`[构建缓存清理] 未找到环境 ${envId} 的配置`);
		return;
	}

	const execution = await createScheduleExecution({
		scheduleType: 'build_cache_prune',
		scheduleId: envId,
		environmentId: envId,
		entityName: `构建缓存清理: ${env.name}`,
		triggeredBy,
		status: 'running'
	});

	await updateScheduleExecution(execution.id, {
		startedAt: new Date().toISOString()
	});

	const log = async (message: string) => {
		console.log(`[构建缓存清理] [${env.name}] ${message}`);
		await appendScheduleExecutionLog(execution.id, `[${new Date().toISOString()}] ${message}`);
	};

	try {
		const pruneMode = settings.pruneMode || 'dangling';
		const all = pruneMode === 'all';

		await log(`开始构建缓存清理 (模式: ${pruneMode}, 环境 ID ${envId})`);

		// A prune that fails part way may still have freed space.
		const result = await pruneBuildCache(
			{ all, until: settings.until, reservedSpace: settings.reservedSpace },
			envId
		).finally(() => invalidateDiskUsage(envId));

		const spaceReclaimed: number | undefined = result?.SpaceReclaimed;
		const cachesDeleted = result?.CachesDeleted?.length ?? 0;

		const reclaimed = spaceReclaimed === undefined ? '' : `, 回收 ${formatBytes(spaceReclaimed)}`;
		await log(`清理完成: 移除 ${cachesDeleted} 条缓存记录${reclaimed}`);

		const updatedSettings: BuildCachePruneSettings = {
			...settings,
			lastPruned: new Date().toISOString(),
			lastResult: {
				spaceReclaimed,
				cachesDeleted
			}
		};
		await setBuildCachePruneSettings(envId, updatedSettings);

		await updateScheduleExecution(execution.id, {
			status: 'success',
			completedAt: new Date().toISOString(),
			duration: Date.now() - startTime,
			details: {
				pruneMode,
				spaceReclaimed,
				cachesDeleted
			}
		});

		// Notify only when something was actually reclaimed.
		if (spaceReclaimed !== undefined && spaceReclaimed > 0) {
			await sendEventNotification('build_cache_prune_success', {
				title: `构建缓存清理完成 — ${env.name}`,
				message: `已回收 ${formatBytes(spaceReclaimed)} 构建缓存 (共 ${cachesDeleted} 条记录)`,
				type: 'success'
			}, envId);
		}

	} catch (error: any) {
		await log(`错误: ${error.message}${error.statusCode ? ` (HTTP ${error.statusCode})` : ''}`);

		await updateScheduleExecution(execution.id, {
			status: 'failed',
			completedAt: new Date().toISOString(),
			duration: Date.now() - startTime,
			errorMessage: error.message
		});

		await sendEventNotification('build_cache_prune_failed', {
			title: `构建缓存清理失败 — ${env.name}`,
			message: `构建缓存清理失败: ${error.message}`,
			type: 'error'
		}, envId);
	}
}
