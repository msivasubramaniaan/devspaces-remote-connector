import type {
    V1alpha2DevWorkspaceSpecTemplateCommands,
    V1alpha2DevWorkspaceSpecTemplateCommandsItemsExecEnv
} from '@devfile/api';

import * as vscode from 'vscode';

import type { ActiveConnectionInfo } from '../commands/remoteCommands';
import { DevfileTaskExecutor } from './devfileTaskExecutor';
import { K8sFlattenedDevfileReader } from './k8sFlattenedDevfileReader';
import { Logger } from '../util/Logger';

interface DevfileTaskDefinition extends vscode.TaskDefinition {
    command: string;
    component: string;
    workdir?: string;
}

type GetKubeConfig = () => Promise<import('@kubernetes/client-node').KubeConfig>;

export class DevfileTaskProvider implements vscode.TaskProvider {

    private readonly logger = Logger.getInstance();

    private readonly executor: DevfileTaskExecutor;

    private readonly devfileReader: K8sFlattenedDevfileReader;

    private cachedTasks: vscode.Task[] = [];

    private preloadPromise?: Promise<void>;

    constructor(
        private readonly conn: ActiveConnectionInfo,
        getKubeConfig: GetKubeConfig
    ) {
        this.executor = new DevfileTaskExecutor(conn, getKubeConfig);

        this.devfileReader = new K8sFlattenedDevfileReader(
            getKubeConfig,
            this.conn.namespace,
            this.conn.devworkspaceId
        );


    }

    preloadTasks(): Promise<void> {
        if (!this.preloadPromise) {
            this.preloadPromise = this.computeTasks()
                .then(tasks => {
                    this.cachedTasks = tasks;
                })
                .catch(error => {
                    this.preloadPromise = undefined;

                    this.logger.error(
                        `Failed to preload Devfile tasks: ${error instanceof Error ? error.message : String(error)
                        }`
                    );

                    throw error;
                });
        }

        return this.preloadPromise;
    }

    async provideTasks(): Promise<vscode.Task[]> {
        await this.preloadTasks();
        return this.cachedTasks;
    }

    resolveTask(_task: vscode.Task): vscode.ProviderResult<vscode.Task> {
        return undefined;
    }

    private async computeTasks(): Promise<vscode.Task[]> {
        const devfileCommands = await this.fetchDevfileCommands();

        const tasks: vscode.Task[] = [];

        for (const command of devfileCommands) {
            const exec = command.exec;

            if (!exec?.commandLine || !exec.component) {
                continue;
            }

            const importedByAttribute =
                (command.attributes as Record<string, unknown> | undefined)
                ?.['controller.devfile.io/imported-by'];

            if (
                importedByAttribute !== undefined &&
                importedByAttribute !== 'parent'
            ) {
                continue;
            }

            if (/^init-ssh-agent-command-\d+$/.test(command.id)) {
                continue;
            }

            tasks.push(
                this.createCheTask(
                    exec.label || command.id,
                    exec.commandLine,
                    exec.workingDir || '${PROJECT_SOURCE}',
                    exec.component,
                    exec.env
                )
            );
        }

        this.logger.info(`Registered ${tasks.length} Devfile task(s).`);

        return tasks;
    }

    private async fetchDevfileCommands():
        Promise<V1alpha2DevWorkspaceSpecTemplateCommands[]> {

        const devfile = await this.devfileReader.get();

        const commands = devfile.commands ?? [];

        this.logger.info(
            `Detected ${commands.length} command(s) in flattened Devfile.`
        );

        return commands;
    }

    private createCheTask(
        name: string,
        command: string,
        workdir: string,
        component: string,
        env?: Array<V1alpha2DevWorkspaceSpecTemplateCommandsItemsExecEnv>
    ): vscode.Task {

        const definition: DevfileTaskDefinition = {
            type: 'devfile',
            command,
            workdir,
            component
        };

        const execution = new vscode.CustomExecution(
            async (): Promise<vscode.Pseudoterminal> => {
                return this.executor.createPseudoterminal(
                    command,
                    workdir,
                    component,
                    env
                );
            }
        );

        const task = new vscode.Task(
            definition,
            vscode.TaskScope.Workspace,
            name,
            'devfile',
            execution,
            []
        );

        task.detail = `Devfile command: ${command}`;

        return task;
    }
}
