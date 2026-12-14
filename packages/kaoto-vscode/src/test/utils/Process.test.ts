import { assert } from 'chai';
import { getInstalledCamelPluginNames } from '../../utils/Process';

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
