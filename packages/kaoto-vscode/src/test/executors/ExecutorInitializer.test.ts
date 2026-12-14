import { assert } from 'chai';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { DEFAULT_CAMEL_VERSION_FALLBACK } from '../../constants';
import { ensureExecutorAvailable, IExecutorHandler, prepareCamelLauncher } from '../../executors/ExecutorInitializer';
import { isLauncherAffectedByNestedJarPaths } from '../../utils/Version';
import { initializeKaotoCatalogService, preserveKaotoCatalogServiceInstance } from '../utils/TestSetup';

suite('ExecutorInitializer - prepareCamelLauncher', () => {
	const launcherJarPath = 'C:\\storage\\camel-launcher-4.22.1.redhat-00021\\extracted\\camel-launcher-4.22.1.redhat-00021.jar';
	const downloader = { ensureLauncher: async () => launcherJarPath };

	function pluginCheckRecorder() {
		const checkedLaunchers: string[] = [];
		return {
			checkedLaunchers,
			checkCamelLauncherPlugins: async (launcherPath: string) => {
				checkedLaunchers.push(launcherPath);
			},
		};
	}

	test('Should add the plugins of a Red Hat build launcher, which does not register its bundled plugins', async () => {
		const handler = pluginCheckRecorder();

		const result = await prepareCamelLauncher('4.22.1.redhat-00021', downloader, handler);

		assert.equal(result, launcherJarPath);
		assert.deepEqual(handler.checkedLaunchers, [launcherJarPath]);
	});

	test('Should not run the launcher to check its plugins when it registers its bundled plugins', async () => {
		const handler = pluginCheckRecorder();

		const result = await prepareCamelLauncher('4.24.0', downloader, handler);

		assert.equal(result, launcherJarPath);
		assert.deepEqual(handler.checkedLaunchers, []);
	});
});

suite('ExecutorInitializer - ensureExecutorAvailable', () => {
	const context = {} as vscode.ExtensionContext;
	let publishedAvailability: boolean[];

	/** The executor handler of the extension, whose JBang check answers when the test says so */
	function executorHandler(jbangOnPath: Promise<boolean>): IExecutorHandler {
		return {
			checkJbangOnPath: () => jbangOnPath,
			checkJavaOnPath: async () => true,
			checkJBangTrustedSources: async () => {},
			checkCamelJBangPlugins: async () => {},
			checkCamelLauncherPlugins: async () => {},
			setExecutorAvailable: async (available: boolean) => {
				publishedAvailability.push(available);
			},
		};
	}

	setup(async () => {
		publishedAvailability = [];
		await vscode.workspace.getConfiguration('kaoto').update('executor.type', 'jbang', vscode.ConfigurationTarget.Workspace);
	});

	teardown(async () => {
		await vscode.workspace.getConfiguration('kaoto').update('executor.type', undefined, vscode.ConfigurationTarget.Workspace);
	});

	test('Should keep the result of the latest initialization when an earlier one finishes after it', async () => {
		let finishEarlierCheck: (jbangOnPath: boolean) => void = () => {};
		const earlierCheck = new Promise<boolean>((resolve) => {
			finishEarlierCheck = resolve;
		});

		const earlierInitialization = ensureExecutorAvailable(context, executorHandler(earlierCheck));
		await ensureExecutorAvailable(context, executorHandler(Promise.resolve(false)));
		finishEarlierCheck(true);
		await earlierInitialization;

		assert.isFalse(publishedAvailability.at(-1), `published availability: ${publishedAvailability.join(', ')}`);
	});

	test('Should publish the result of an initialization that nothing replaced', async () => {
		await ensureExecutorAvailable(context, executorHandler(Promise.resolve(true)));

		assert.deepEqual(publishedAvailability, [false, true]);
	});
});

suite('ExecutorInitializer - ensureExecutorAvailable with the Camel Launcher', () => {
	let publishedAvailability: boolean[];
	let checkedLaunchers: string[];
	let storageDir: string;
	let restoreCatalogServiceInstance: () => void;
	const restores: (() => void)[] = [];

	function executorHandler(javaOnPath: boolean): IExecutorHandler {
		return {
			checkJbangOnPath: async () => false,
			checkJavaOnPath: async () => javaOnPath,
			checkJBangTrustedSources: async () => {},
			checkCamelJBangPlugins: async () => {},
			checkCamelLauncherPlugins: async (launcherJarPath: string) => {
				checkedLaunchers.push(launcherJarPath);
			},
			setExecutorAvailable: async (available: boolean) => {
				publishedAvailability.push(available);
			},
		};
	}

	/** Puts the launcher of the selected catalog in the storage, as an earlier start would have, so nothing is downloaded */
	async function storeLauncherOfSelectedCatalog(): Promise<string> {
		const catalogService = await initializeKaotoCatalogService();
		const catalog = await catalogService.getSelectedIntegrationCatalog();
		const version = catalogService.getCamelVersionForCLI(catalog, 'camel-launcher') || DEFAULT_CAMEL_VERSION_FALLBACK;
		const launcherDir = path.join(storageDir, `camel-launcher-${version}`);
		const jarName = `camel-launcher-${version}.jar`;
		fs.mkdirSync(path.join(launcherDir, 'extracted'), { recursive: true });
		fs.writeFileSync(path.join(launcherDir, jarName), 'launcher');
		fs.writeFileSync(path.join(launcherDir, 'extracted', jarName), 'extracted launcher');
		return version;
	}

	suiteSetup(() => {
		restoreCatalogServiceInstance = preserveKaotoCatalogServiceInstance();
	});

	setup(async () => {
		publishedAvailability = [];
		checkedLaunchers = [];
		storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaoto-executor-initializer-'));
		const original = vscode.window.showWarningMessage;
		Object.defineProperty(vscode.window, 'showWarningMessage', { value: async () => undefined, configurable: true });
		restores.push(() => Object.defineProperty(vscode.window, 'showWarningMessage', { value: original, configurable: true }));
		await vscode.workspace.getConfiguration('kaoto').update('executor.type', 'camel-launcher', vscode.ConfigurationTarget.Workspace);
	});

	teardown(async () => {
		while (restores.length > 0) {
			restores.pop()!();
		}
		await vscode.workspace.getConfiguration('kaoto').update('executor.type', undefined, vscode.ConfigurationTarget.Workspace);
		fs.rmSync(storageDir, { recursive: true, force: true });
	});

	suiteTeardown(() => {
		restoreCatalogServiceInstance();
	});

	test('Should keep the executor unavailable when Java is not on the PATH', async () => {
		await ensureExecutorAvailable({} as vscode.ExtensionContext, executorHandler(false));

		assert.deepEqual(publishedAvailability, [false, false]);
		assert.deepEqual(checkedLaunchers, []);
	});

	test('Should make the executor available once the launcher of the selected catalog is ready', async () => {
		const version = await storeLauncherOfSelectedCatalog();
		const context = { globalStorageUri: vscode.Uri.file(storageDir) } as vscode.ExtensionContext;

		await ensureExecutorAvailable(context, executorHandler(true));

		assert.deepEqual(publishedAvailability, [false, true]);
		const expectedPluginChecks = isLauncherAffectedByNestedJarPaths(version)
			? [path.join(context.globalStorageUri.fsPath, `camel-launcher-${version}`, 'extracted', `camel-launcher-${version}.jar`)]
			: [];
		assert.deepEqual(checkedLaunchers, expectedPluginChecks);
	});

	test('Should keep the executor unavailable when its setup fails', async () => {
		const handler = executorHandler(true);
		handler.checkJavaOnPath = () => Promise.reject(new Error('java could not be started'));

		await ensureExecutorAvailable({} as vscode.ExtensionContext, handler);

		assert.deepEqual(publishedAvailability, [false, false]);
	});
});
