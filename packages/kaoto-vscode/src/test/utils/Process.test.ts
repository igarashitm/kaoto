import { assert } from 'chai';
import { getInstalledCamelPluginNames, runFileWithStatusBar } from '../../utils/Process';

suite('Process - getInstalledCamelPluginNames', () => {
	test('Should find no plugins when the CLI prints nothing', () => {
		assert.deepEqual(getInstalledCamelPluginNames(''), []);
	});

	test('Should read the plugin names from the NAME column', () => {
		const pluginGetOutput = [
			'Installed plugins:',
			'',
			' NAME        COMMAND     VENDOR  DEPENDENCY                                      DESCRIPTION                          ',
			' kubernetes  kubernetes  ASF     org.apache.camel:camel-jbang-plugin-kubernetes  Run Camel applications on Kubernetes ',
			' test        test        ASF     org.apache.camel:camel-jbang-plugin-test        Manage tests for Camel applications  ',
			'',
		].join('\r\n');

		assert.deepEqual(getInstalledCamelPluginNames(pluginGetOutput), ['kubernetes', 'test']);
	});

	test('Should not take a word of the description for a plugin name', () => {
		const pluginGetOutput = [
			'Installed plugins:',
			'',
			' NAME        COMMAND     VENDOR  DEPENDENCY                                      DESCRIPTION',
			' kubernetes  kubernetes  ASF     org.apache.camel:camel-jbang-plugin-kubernetes  Run and test Camel applications on Kubernetes',
		].join('\n');

		assert.deepEqual(getInstalledCamelPluginNames(pluginGetOutput), ['kubernetes']);
	});
});

suite('Process - runFileWithStatusBar', () => {
	test('Should pass an argument to the program as it is, without a shell expanding it', async () => {
		const launcherJarPath = 'C:\\Users\\dev$HOME%USERNAME%`whoami`\\camel-launcher.jar';

		const output = await runFileWithStatusBar('node', ['-e', 'process.stdout.write(process.argv[1])', launcherJarPath], 'Testing...');

		assert.isTrue(output.success, output.stderr);
		assert.equal(output.stdout, launcherJarPath);
	});

	test('Should report a program that fails', async () => {
		const output = await runFileWithStatusBar('node', ['-e', 'process.exit(3)'], 'Testing...');

		assert.isFalse(output.success);
	});
});
