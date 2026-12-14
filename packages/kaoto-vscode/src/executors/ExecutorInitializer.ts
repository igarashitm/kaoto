import * as vscode from 'vscode';
import { CamelExecutorFactory } from './CamelExecutorFactory';
import { CamelLauncherDownloader } from '../services/CamelLauncherDownloader';
import { KaotoCatalogService } from '../services/KaotoCatalogService';
import { KaotoOutputChannel } from '../extension/KaotoOutputChannel';
import { DEFAULT_CAMEL_VERSION_FALLBACK, KAOTO_EXECUTOR_TYPE_SETTING_ID } from '../constants';
import { isLauncherAffectedByNestedJarPaths } from '../utils/Version';

export interface IExecutorHandler {
	checkJbangOnPath(): Promise<boolean>;
	checkJavaOnPath(): Promise<boolean>;
	checkJBangTrustedSources(): Promise<void>;
	checkCamelJBangPlugins(): Promise<void>;
	checkCamelLauncherPlugins(launcherJarPath: string): Promise<void>;
	setExecutorAvailable(available: boolean): Promise<void>;
}

/**
 * Downloads the Camel Launcher, extracted when its version needs it, and adds the Camel plugins that Kaoto uses when
 * the launcher cannot register its bundled plugins itself. Checking them starts the launcher, which takes a few seconds,
 * so launchers that register their plugins skip it.
 * @returns the launcher jar to run
 */
export async function prepareCamelLauncher(
	version: string,
	downloader: Pick<CamelLauncherDownloader, 'ensureLauncher'>,
	handler: Pick<IExecutorHandler, 'checkCamelLauncherPlugins'>,
): Promise<string> {
	const launcherPath = await downloader.ensureLauncher(version);
	if (isLauncherAffectedByNestedJarPaths(version)) {
		await handler.checkCamelLauncherPlugins(launcherPath);
	}
	return launcherPath;
}

/** Counts the calls of ensureExecutorAvailable, so a call knows whether a newer one started after it */
let latestInitialization = 0;

/**
 * Ensure executor is available and configured.
 * Handles both JBang and Camel Launcher setup with status bar feedback.
 * @param context - Extension context
 * @param contextHandler - Executor handler providing tool checks and availability control
 * @param forceReinitialize - Force re-initialization even if executor is already available
 */
export async function ensureExecutorAvailable(
	context: vscode.ExtensionContext,
	contextHandler: IExecutorHandler,
	forceReinitialize: boolean = false,
): Promise<void> {
	// A settings change or a catalog selection starts a new initialization while an earlier one may still wait for a
	// download or a check. Only the latest one publishes its result, so an earlier one cannot overwrite it.
	const initialization = ++latestInitialization;
	const publishAvailability = async (available: boolean, readyMessage?: string) => {
		if (initialization !== latestInitialization) {
			KaotoOutputChannel.logInfo(`A newer executor initialization replaced this one; its result (available: ${available}) is ignored`);
			return;
		}
		if (available && readyMessage) {
			vscode.window.setStatusBarMessage(readyMessage, 3000);
		}
		await contextHandler.setExecutorAvailable(available);
	};

	await publishAvailability(false);

	try {
		if (forceReinitialize) {
			CamelExecutorFactory.resetExecutor();
			KaotoOutputChannel.logInfo('Executor cache reset for re-initialization');
		}

		const config = vscode.workspace.getConfiguration();
		const executorType = config.get<string>(KAOTO_EXECUTOR_TYPE_SETTING_ID, 'camel-launcher');

		if (executorType === 'jbang') {
			await publishAvailability(await setUpJBang(contextHandler), '$(check) Kaoto: JBang ready');
		} else if (executorType === 'camel-launcher') {
			await publishAvailability(await setUpCamelLauncher(context, contextHandler), '$(check) Kaoto: Camel Launcher ready');
		}
	} catch (error) {
		const isLauncherNotFound = error instanceof Error && error.name === 'LauncherNotFoundError';
		const errorMessage = error instanceof Error ? error.message : String(error);

		if (isLauncherNotFound) {
			KaotoOutputChannel.logWarning(errorMessage);
			vscode.window.showWarningMessage(errorMessage);
		} else {
			KaotoOutputChannel.logError('Failed to setup executor', error);
			vscode.window.showWarningMessage(`Failed to setup executor: ${errorMessage}. It will be configured when first needed.`);
		}

		await publishAvailability(false);
	}
}

/**
 * Checks that JBang is on the PATH, then its trusted sources and its Camel plugins.
 * @returns whether JBang can run Camel
 */
async function setUpJBang(contextHandler: IExecutorHandler): Promise<boolean> {
	KaotoOutputChannel.logInfo('Checking JBang availability...');

	const resolvedJbang = await contextHandler.checkJbangOnPath();

	if (!resolvedJbang) {
		KaotoOutputChannel.logWarning('JBang not found on PATH');
		vscode.window.setStatusBarMessage('$(warning) Kaoto: JBang not found', 5000);
		return false;
	}

	await contextHandler.checkJBangTrustedSources();
	await contextHandler.checkCamelJBangPlugins();

	KaotoOutputChannel.logInfo('JBang is ready');
	return true;
}

/**
 * Checks that Java is on the PATH, then prepares the Camel Launcher of the selected catalog.
 * @returns whether the Camel Launcher can run Camel
 */
async function setUpCamelLauncher(context: vscode.ExtensionContext, contextHandler: IExecutorHandler): Promise<boolean> {
	KaotoOutputChannel.logInfo('Checking Java availability...');

	const javaAvailable = await contextHandler.checkJavaOnPath();

	if (!javaAvailable) {
		KaotoOutputChannel.logWarning('Java not found on PATH');
		vscode.window.setStatusBarMessage('$(warning) Kaoto: Java not found', 5000);
		return false;
	}

	const catalogService = KaotoCatalogService.getInstance();
	const catalog = await catalogService.getSelectedIntegrationCatalog();
	const version = catalogService.getCamelVersionForCLI(catalog, 'camel-launcher') || DEFAULT_CAMEL_VERSION_FALLBACK;
	const downloader = new CamelLauncherDownloader(context);

	KaotoOutputChannel.logInfo(`Downloading Camel Launcher ${version}...`);
	const statusBarMessage = vscode.window.setStatusBarMessage(`Kaoto: Preparing Camel Launcher ${version}...`);
	try {
		const launcherPath = await prepareCamelLauncher(version, downloader, contextHandler);
		KaotoOutputChannel.logInfo(`Camel Launcher ${version} ready at: ${launcherPath}`);
		return true;
	} finally {
		statusBarMessage.dispose();
	}
}
