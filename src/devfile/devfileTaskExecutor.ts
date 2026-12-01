
import * as vscode from 'vscode';
import * as k8s from '@kubernetes/client-node';
import { PassThrough, Writable } from 'stream';

import { ActiveConnectionInfo } from '../commands/remoteCommands';
import { findWorkspacePodAndContainer } from '../kubernetes/KubeAuthHelper';
import {
    V1alpha2DevWorkspaceSpecTemplateCommandsItemsExecEnv
} from '@devfile/api';

type GetKubeConfig = () => Promise<k8s.KubeConfig>;

export class DevfileTaskExecutor {

    constructor(
        private readonly conn: ActiveConnectionInfo,
        private readonly getKubeConfig: GetKubeConfig
    ) { }

    createPseudoterminal(
        command: string,
        workdir: string,
        component: string,
        env?: V1alpha2DevWorkspaceSpecTemplateCommandsItemsExecEnv[]
    ): vscode.Pseudoterminal {
        return new KubernetesTaskTerminal(
            this.conn,
            this.getKubeConfig,
            command,
            workdir,
            component,
            env
        );
    }
}

class KubernetesTaskTerminal implements vscode.Pseudoterminal {

    private readonly writeEmitter = new vscode.EventEmitter<string>();
    private readonly closeEmitter = new vscode.EventEmitter<number>();

    readonly onDidWrite = this.writeEmitter.event;
    readonly onDidClose = this.closeEmitter.event;

    private readonly abortController = new AbortController();

    private stdin?: PassThrough;
    private socket?: any;
    private closed = false;
    private started = false;

    constructor(
        private readonly conn: ActiveConnectionInfo,
        private readonly getKubeConfig: GetKubeConfig,
        private readonly command: string,
        private readonly workdir: string,
        private readonly component: string,
        private readonly env?: V1alpha2DevWorkspaceSpecTemplateCommandsItemsExecEnv[]
    ) { }

    open(): void {
        if (this.started) {
            return;
        }

        this.started = true;
        void this.execute();
    }

    close(): void {
        if (this.closed) {
            return;
        }

        this.closed = true;

        this.abortController.abort();

        this.stdin?.destroy();
        this.socket?.close();

        this.closeEmitter.fire(130);

    }

    handleInput(data: string): void {
        this.stdin?.write(data);
    }

    private async execute(): Promise<void> {
        try {
            this.throwIfClosed();

            this.writeEmitter.fire(
                `Connecting to DevSpaces workspace: ${this.conn.workspaceName}\r\n`
            );

            const kubeConfig = await this.getKubeConfig();
            this.throwIfClosed();

            const { podName } =
                await findWorkspacePodAndContainer(
                    kubeConfig,
                    this.conn.namespace,
                    this.conn.devworkspaceId
                );

            this.throwIfClosed();

            const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);

            const pod = await coreApi.readNamespacedPod({
                name: podName,
                namespace: this.conn.namespace
            });

            this.throwIfClosed();

            const availableContainers =
                pod.spec?.containers?.map(container => container.name) ?? [];

            const targetContainer = availableContainers.find(
                name => name === this.component
            );

            if (!targetContainer) {
                throw new Error(
                    `Unable to resolve Devfile component '${this.component}'. ` +
                    `Available containers: ${availableContainers.join(', ')}`
                );
            }

            const shellCommand = this.buildShellCommand();

            this.throwIfClosed();

            this.writeEmitter.fire(
                `Executing Devfile command in container '${targetContainer}'...\r\n\r\n`
            );

            await this.startKubernetesExecution(
                kubeConfig,
                podName,
                targetContainer,
                shellCommand
            );

        } catch (error) {
            if (this.abortController.signal.aborted) {
                return;
            }

            const message = error instanceof Error
                ? error.message
                : String(error);

            this.writeEmitter.fire(
                `\r\nDevfile task execution failed: ${message}\r\n`
            );

            this.finish(1);
        }
    }

    private async startKubernetesExecution(
        kubeConfig: k8s.KubeConfig,
        podName: string,
        containerName: string,
        shellCommand: string
    ): Promise<void> {
        this.throwIfClosed();

        const exec = new k8s.Exec(kubeConfig);

        this.stdin = new PassThrough();

        const stdout = this.createOutputStream();
        const stderr = this.createOutputStream();

        const socket = await exec.exec(
            this.conn.namespace,
            podName,
            containerName,
            ['/bin/sh', '-c', shellCommand],
            stdout,
            stderr,
            this.stdin,
            true,
            (status: k8s.V1Status) => {
                const exitCause = status.details?.causes?.find(
                    cause => cause.reason === 'ExitCode'
                );

                const parsedExitCode = Number(exitCause?.message);

                this.finish(
                    status.status === 'Success'
                        ? 0
                        : Number.isFinite(parsedExitCode)
                            ? parsedExitCode
                            : 1
                );
            }
        );

        // Cancellation may happen while exec.exec() is awaiting.
        if (this.closed) {
            socket.close();
            return;
        }

        this.socket = socket;

        socket.on('error', (error: Error) => {
            if (this.closed) {
                return;
            }

            this.writeEmitter.fire(
                `\r\nKubernetes exec error: ${error.message}\r\n`
            );

            this.finish(1);
        });

        socket.on('close', () => {
            if (!this.closed) {
                this.finish(1);
            }
        });
    }

    private buildShellCommand(): string {
        const parts: string[] = [];

        const resolvedWorkdir = this.resolveWorkingDirectory();

        if (resolvedWorkdir) {
            parts.push(`cd -- ${this.shellQuote(resolvedWorkdir)}`);
        }

        for (const variable of this.env ?? []) {
            parts.push(
                `export ${variable.name}=${this.shellQuote(variable.value)}`
            );
        }

        // Execute the original Devfile command.
        // Remaining shell variables are expanded inside the container.
        parts.push(this.command);

        return parts.join(' && ');
    }

    private resolveWorkingDirectory(): string {
        const workspaceFolder =
            vscode.workspace.workspaceFolders?.[0]?.uri.path;

        const variables: Record<string, string | undefined> = {
            PROJECT_SOURCE: this.conn.projectFolder ?? workspaceFolder,
            PROJECTS_ROOT: '/projects'
        };

        const variablePattern = /\$\{([A-Z_]+)\}|\$([A-Z_]+)/g;

        const resolved = this.workdir.replace(
            variablePattern,
            (match, bracedName, plainName) => {
                const variableName = bracedName ?? plainName;
                const value = variables[variableName];

                // Preserve variables that should be expanded inside the container.
                return value ?? match;
            }
        );

        return this.normalizeContainerPath(resolved);
    }

    /**
     * Normalize paths for Linux container execution.
     * Never use Windows path utilities for container paths.
     */
    private normalizeContainerPath(workdir: string): string {
        return workdir
            .replace(/\\/g, '/')
            .replace(/\/+/g, '/');
    }

    private shellQuote(value: string): string {
        return `'${value.replace(/'/g, `'\\''`)}'`;
    }

    private createOutputStream(): Writable {
        return new Writable({
            write: (chunk, _encoding, callback) => {
                this.writeEmitter.fire(
                    Buffer.isBuffer(chunk)
                        ? chunk.toString('utf8')
                        : String(chunk)
                );

                callback();
            }
        });
    }

    private throwIfClosed(): void {
        if (this.abortController.signal.aborted) {
            throw new Error('Devfile task execution was cancelled.');
        }
    }

    private finish(exitCode: number): void {
        if (this.closed) {
            return;
        }

        this.closed = true;

        this.stdin?.destroy();

        this.closeEmitter.fire(exitCode);

    }
}
