import { assert } from 'chai';
import { prepareCamelLauncher } from '../../executors/ExecutorInitializer';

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
