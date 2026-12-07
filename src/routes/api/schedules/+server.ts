/**
 * Schedules API - List all active schedules
 *
 * GET /api/schedules - Returns all enabled schedules (container auto-updates, git stack syncs, and system jobs)
 */

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { filterByAccessibleEnv } from '$lib/server/env-scope-filter';
import {
	getEnabledAutoUpdateSettings,
	getEnabledAutoUpdateGitStacks,
	getAllAutoUpdateSettings,
	getAllAutoUpdateGitStacks,
	getAllEnvUpdateCheckSettings,
	getAllImagePruneSettings,
	getAllBuildCachePruneSettings,
	getAllEnvReportSettings,
	getBackupConfigs,
	getBackupDestination,
	getBackupDestinations,
	getLastExecutionForSchedule,
	getRecentExecutionsForSchedule,
	getEnvironment,
	getEnvironmentTimezone,
	type ScheduleExecutionData,
	type VulnerabilityCriteria
} from '$lib/server/db';
import { getNextRun, getSystemSchedules } from '$lib/server/scheduler';
import { getGlobalScannerDefaults, getScannerSettingsWithDefaults } from '$lib/server/scanner';
import { authorize } from '$lib/server/authorize';
import { containerActionScheduleRows } from '$lib/server/scheduled-actions-list';

export interface ScheduleInfo {
	id: number;
	type: 'container_update' | 'container_start' | 'container_stop' | 'git_stack_sync' | 'system_cleanup' | 'env_update_check' | 'image_prune' | 'build_cache_prune' | 'backup' | 'repo_prune' | 'repo_check' | 'repo_verify' | 'stack_deploy' | 'deploy_log_reconcile' | 'env_report';
	name: string;
	entityName: string;
	description?: string;
	environmentId: number | null;
	environmentName: string | null;
	enabled: boolean;
	scheduleType: string;
	cronExpression: string | null;
	nextRun: string | null;
	lastExecution: ScheduleExecutionData | null;
	recentExecutions: ScheduleExecutionData[];
	isSystem: boolean;
	// Container update specific fields
	envHasScanning?: boolean;
	vulnerabilityCriteria?: VulnerabilityCriteria | null;
	// Scheduled start/stop: whether the container's labels set it
	source?: 'ui' | 'label';
}

/**
 * @openapi
 * summary: List all schedules (container/env auto-updates, scheduled container start/stop, git syncs, image-prune, backups, repo maintenance, system jobs)
 * resp-200: {schedules:array<{id:integer!, type:string!, name:string!, entityName:string!, environmentId:integer, enabled:boolean!, cronExpression:string, nextRun:string, isSystem:boolean!}>!}
 * resp-403: Permission denied (missing schedules:view)
 * resp-500: Unexpected error while assembling the schedule list
 */
export const GET: RequestHandler = async ({ cookies }) => {
	const auth = await authorize(cookies);

	const permDenied = await auth.requirePermission('schedules', 'view');
	if (permDenied) return permDenied;

	try {
		const schedules: ScheduleInfo[] = [];

		// Pre-fetch global scanner defaults ONCE (CLI args are global, not per-environment)
		const globalScannerDefaults = await getGlobalScannerDefaults();

		// Get container auto-update schedules (get all, not just enabled, so we can show them in the grid)
		const containerSettings = await getAllAutoUpdateSettings();
		const containerSchedules = await Promise.all(
			containerSettings.map(async (setting) => {
				const [env, lastExecution, recentExecutions, scannerSettings, timezone] = await Promise.all([
					setting.environmentId ? getEnvironment(setting.environmentId) : null,
					getLastExecutionForSchedule('container_update', setting.id),
					getRecentExecutionsForSchedule('container_update', setting.id, 5),
					getScannerSettingsWithDefaults(setting.environmentId ?? undefined, globalScannerDefaults),
					setting.environmentId ? getEnvironmentTimezone(setting.environmentId) : 'UTC'
				]);
				const isEnabled = setting.enabled ?? false;
				const nextRun = isEnabled && setting.cronExpression ? getNextRun(setting.cronExpression, timezone) : null;
				// Check if env has scanning enabled
				const envHasScanning = scannerSettings.scanner !== 'none';

				return {
					id: setting.id,
					type: 'container_update' as const,
					name: `更新容器：${setting.containerName}`,
					entityName: setting.containerName,
					environmentId: setting.environmentId ?? null,
					environmentName: env?.name ?? null,
					enabled: isEnabled,
					scheduleType: setting.scheduleType ?? 'daily',
					cronExpression: setting.cronExpression ?? null,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: false,
					envHasScanning,
					vulnerabilityCriteria: setting.vulnerabilityCriteria ?? null
				};
			})
		);
		schedules.push(...containerSchedules);
		schedules.push(...(await containerActionScheduleRows()));

		// Get git stack auto-sync schedules
		const gitStacks = await getAllAutoUpdateGitStacks();
		const gitSchedules = await Promise.all(
			gitStacks.map(async (stack) => {
				const [env, lastExecution, recentExecutions, timezone] = await Promise.all([
					stack.environmentId ? getEnvironment(stack.environmentId) : null,
					getLastExecutionForSchedule('git_stack_sync', stack.id),
					getRecentExecutionsForSchedule('git_stack_sync', stack.id, 5),
					stack.environmentId ? getEnvironmentTimezone(stack.environmentId) : 'UTC'
				]);
				const isEnabled = stack.autoUpdate ?? false;
				const nextRun = isEnabled && stack.autoUpdateCron ? getNextRun(stack.autoUpdateCron, timezone) : null;

				return {
					id: stack.id,
					type: 'git_stack_sync' as const,
					name: `Git 同步：${stack.stackName}`,
					entityName: stack.stackName,
					environmentId: stack.environmentId ?? null,
					environmentName: env?.name ?? null,
					enabled: isEnabled,
					scheduleType: stack.autoUpdateSchedule ?? 'daily',
					cronExpression: stack.autoUpdateCron ?? null,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: false
				};
			})
		);
		schedules.push(...gitSchedules);

		// Get environment update check schedules
		const envUpdateCheckConfigs = await getAllEnvUpdateCheckSettings();
		const envUpdateCheckSchedules = await Promise.all(
			envUpdateCheckConfigs.map(async ({ envId, settings }) => {
				const [env, lastExecution, recentExecutions, scannerSettings, timezone] = await Promise.all([
					getEnvironment(envId),
					getLastExecutionForSchedule('env_update_check', envId),
					getRecentExecutionsForSchedule('env_update_check', envId, 5),
					getScannerSettingsWithDefaults(envId, globalScannerDefaults),
					getEnvironmentTimezone(envId)
				]);
				const isEnabled = settings.enabled ?? false;
				const nextRun = isEnabled && settings.cron ? getNextRun(settings.cron, timezone) : null;
				const envHasScanning = scannerSettings.scanner !== 'none';

				// Build description based on autoUpdate and scanning status
				let description: string;
				if (settings.autoUpdate) {
					description = envHasScanning ? '检查、扫描并自动更新容器' : '检查并自动更新容器';
				} else {
					description = '检查容器更新 (仅通知)';
				}

				return {
					id: envId,
					type: 'env_update_check' as const,
					name: `更新环境：${env?.name || '未知'}`,
					entityName: env?.name || '未知',
					description,
					environmentId: envId,
					environmentName: env?.name ?? null,
					enabled: isEnabled,
					scheduleType: 'custom',
					cronExpression: settings.cron ?? null,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: false,
					autoUpdate: settings.autoUpdate,
					envHasScanning,
					vulnerabilityCriteria: settings.autoUpdate ? (settings.vulnerabilityCriteria ?? null) : null
				};
			})
		);
		schedules.push(...envUpdateCheckSchedules);

		// Get image prune schedules
		const imagePruneConfigs = await getAllImagePruneSettings();
		const imagePruneSchedules = await Promise.all(
			imagePruneConfigs.map(async ({ envId, settings }) => {
				const [env, lastExecution, recentExecutions, timezone] = await Promise.all([
					getEnvironment(envId),
					getLastExecutionForSchedule('image_prune', envId),
					getRecentExecutionsForSchedule('image_prune', envId, 5),
					getEnvironmentTimezone(envId)
				]);
				const isEnabled = settings.enabled ?? false;
				const nextRun = isEnabled && settings.cronExpression ? getNextRun(settings.cronExpression, timezone) : null;

				// Build description based on prune mode
				const description = settings.pruneMode === 'all'
					? '清理所有未使用的镜像'
					: '仅清理悬空镜像';

				return {
					id: envId,
					type: 'image_prune' as const,
					name: `清理镜像：${env?.name || '未知'}`,
					entityName: env?.name || '未知',
					description,
					environmentId: envId,
					environmentName: env?.name ?? null,
					enabled: isEnabled,
					scheduleType: 'custom',
					cronExpression: settings.cronExpression ?? null,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: false,
					pruneMode: settings.pruneMode
				};
			})
		);
		schedules.push(...imagePruneSchedules);

		// Get build cache prune schedules
		const buildCachePruneConfigs = await getAllBuildCachePruneSettings();
		const buildCachePruneSchedules = await Promise.all(
			buildCachePruneConfigs.map(async ({ envId, settings }) => {
				const [env, lastExecution, recentExecutions, timezone] = await Promise.all([
					getEnvironment(envId),
					getLastExecutionForSchedule('build_cache_prune', envId),
					getRecentExecutionsForSchedule('build_cache_prune', envId, 5),
					getEnvironmentTimezone(envId)
				]);
				const isEnabled = settings.enabled ?? false;
				const nextRun = isEnabled && settings.cronExpression ? getNextRun(settings.cronExpression, timezone) : null;

				const description = settings.pruneMode === 'all'
					? '清理全部未使用的构建缓存'
					: '仅清理孤立构建缓存';

				return {
					id: envId,
					type: 'build_cache_prune' as const,
					name: `清理构建缓存: ${env?.name || '未知'}`,
					entityName: env?.name || '未知',
					description,
					environmentId: envId,
					environmentName: env?.name ?? null,
					enabled: isEnabled,
					scheduleType: 'custom',
					cronExpression: settings.cronExpression ?? null,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: false,
					pruneMode: settings.pruneMode
				};
			})
		);
		schedules.push(...buildCachePruneSchedules);

		// Scheduled state reports. Listed like any other per-environment schedule so a
		// failed delivery is visible here instead of only in the server log.
		const envReportConfigs = await getAllEnvReportSettings();
		const envReportSchedules = await Promise.all(
			envReportConfigs.map(async ({ envId, settings: cfg }) => {
				const [env, lastExecution, recentExecutions, timezone] = await Promise.all([
					getEnvironment(envId),
					getLastExecutionForSchedule('env_report', envId),
					getRecentExecutionsForSchedule('env_report', envId, 5),
					getEnvironmentTimezone(envId)
				]);
				const isEnabled = cfg.enabled ?? false;
				const nextRun = isEnabled && cfg.cron ? getNextRun(cfg.cron, timezone) : null;

				return {
					id: envId,
					type: 'env_report' as const,
					name: `状态报告: ${env?.name || '未知'}`,
					entityName: env?.name || '未知',
					// The channel is deliberately not named: this list is read under
					// `schedules:view`, which does not carry the notification settings.
					description: `发送 ${cfg.format.toUpperCase()} 格式状态报告邮件`,
					environmentId: envId,
					environmentName: env?.name ?? null,
					enabled: isEnabled,
					scheduleType: 'custom',
					cronExpression: cfg.cron ?? null,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: false
				};
			})
		);
		schedules.push(...envReportSchedules);

		// Get backup schedules (audit #17 — GET must match the SSE stream listing)
		const allBackupConfigs = await getBackupConfigs();
		const backupSchedules = await Promise.all(
			allBackupConfigs
				.filter(c => c.schedule)
				.map(async (config) => {
					const [env, dest, lastExecution, recentExecutions] = await Promise.all([
						config.environmentId ? getEnvironment(config.environmentId) : null,
						getBackupDestination(config.destinationId),
						getLastExecutionForSchedule('backup', config.id),
						getRecentExecutionsForSchedule('backup', config.id, 5)
					]);
					const timezone = config.environmentId ? await getEnvironmentTimezone(config.environmentId) : 'UTC';
					const isEnabled = config.enabled ?? false;
					const nextRun = isEnabled && config.schedule ? getNextRun(config.schedule, timezone) : null;

					return {
						id: config.id,
						type: 'backup' as const,
						name: `备份: ${config.targetName}`,
						entityName: config.targetName,
						description: `将${config.type}备份至${dest?.name || '未知目标存储位置'}`,
						environmentId: config.environmentId,
						environmentName: env?.name ?? null,
						enabled: isEnabled,
						scheduleType: 'custom',
						cronExpression: config.schedule ?? null,
						nextRun: nextRun?.toISOString() ?? null,
						lastExecution: lastExecution ?? null,
						recentExecutions,
						isSystem: false
					};
				})
		);
		schedules.push(...backupSchedules);

		// Get repo maintenance schedules (prune + check + verify from destination
		// policies). Synthetic ids: dest.id + 100000/200000/300000 (matches the
		// stream endpoint and the run/toggle/delete REPO_ID_OFFSET decoding).
		const allDestinations = await getBackupDestinations();
		for (const dest of allDestinations) {
			const policies = dest.policies ? (() => { try { return JSON.parse(dest.policies); } catch { return {}; } })() : {};
			if (policies.pruneEnabled && policies.pruneSchedule) {
				const [lastExec, recentExecs] = await Promise.all([
					getLastExecutionForSchedule('repo_prune', dest.id),
					getRecentExecutionsForSchedule('repo_prune', dest.id, 5)
				]);
				const nextRun = getNextRun(policies.pruneSchedule);
				const maxUnused = policies.pruneMaxUnused ?? '10';
				schedules.push({
					id: dest.id + 100000,
					type: 'repo_prune' as const,
					name: `清理: ${dest.name}`,
					entityName: dest.name,
					description: `清理${dest.name}内未使用的数据 (最大保留未使用数据 ${maxUnused}%)`,
					environmentId: null,
					environmentName: null,
					enabled: true,
					scheduleType: 'custom',
					cronExpression: policies.pruneSchedule,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExec ?? null,
					recentExecutions: recentExecs,
					isSystem: false
				});
			}
			if (policies.checkEnabled && policies.checkSchedule) {
				const [lastExec, recentExecs] = await Promise.all([
					getLastExecutionForSchedule('repo_check', dest.id),
					getRecentExecutionsForSchedule('repo_check', dest.id, 5)
				]);
				const nextRun = getNextRun(policies.checkSchedule);
				schedules.push({
					id: dest.id + 200000,
					type: 'repo_check' as const,
					name: `校验: ${dest.name}`,
					entityName: dest.name,
					description: `检查${dest.name}的数据完整性`,
					environmentId: null,
					environmentName: null,
					enabled: true,
					scheduleType: 'custom',
					cronExpression: policies.checkSchedule,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExec ?? null,
					recentExecutions: recentExecs,
					isSystem: false
				});
			}
			if (policies.verifyEnabled && policies.verifySchedule) {
				const [lastExec, recentExecs] = await Promise.all([
					getLastExecutionForSchedule('repo_verify', dest.id),
					getRecentExecutionsForSchedule('repo_verify', dest.id, 5)
				]);
				const nextRun = getNextRun(policies.verifySchedule);
				const subset = policies.verifyDataSubset || '5%';
				schedules.push({
					id: dest.id + 300000,
					type: 'repo_verify' as const,
					name: `验证: ${dest.name}`,
					entityName: dest.name,
					description: `验证 ${dest.name} 中 ${subset} 的数据`,
					environmentId: null,
					environmentName: null,
					enabled: true,
					scheduleType: 'custom',
					cronExpression: policies.verifySchedule,
					nextRun: nextRun?.toISOString() ?? null,
					lastExecution: lastExec ?? null,
					recentExecutions: recentExecs,
					isSystem: false
				});
			}
		}

		// Get system schedules
		const systemSchedules = await getSystemSchedules();
		const sysSchedules = await Promise.all(
			systemSchedules.map(async (sys) => {
				const [lastExecution, recentExecutions] = await Promise.all([
					getLastExecutionForSchedule(sys.type, sys.id),
					getRecentExecutionsForSchedule(sys.type, sys.id, 5)
				]);

				return {
					id: sys.id,
					type: sys.type,
					name: sys.name,
					entityName: sys.name,
					description: sys.description,
					environmentId: null,
					environmentName: null,
					enabled: sys.enabled,
					scheduleType: 'custom',
					cronExpression: sys.cronExpression,
					nextRun: sys.nextRun,
					lastExecution: lastExecution ?? null,
					recentExecutions,
					isSystem: true
				};
			})
		);
		schedules.push(...sysSchedules);

		// Filter by per-env access (enterprise): caller sees only schedules
		// for envs they can access, plus all system schedules (env null).
		// Free edition / admin: getAccessibleEnvironmentIds returns null,
		// no filtering applied.
		const accessibleEnvIds = await auth.getAccessibleEnvironmentIds();
		const filtered = filterByAccessibleEnv(schedules, accessibleEnvIds);

		// Sort: system jobs last, then by name
		filtered.sort((a, b) => {
			if (a.isSystem !== b.isSystem) return a.isSystem ? 1 : -1;
			return a.name.localeCompare(b.name);
		});

		return json({ schedules: filtered });
	} catch (error: any) {
		console.error('获取定时任务失败:', error);
		return json({ error: error.message }, { status: 500 });
	}
};
