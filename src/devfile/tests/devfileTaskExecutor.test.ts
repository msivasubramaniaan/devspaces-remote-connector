
import * as vscode from 'vscode';
import * as k8s from '@kubernetes/client-node';
import { EventEmitter } from 'events';
import * as KubeAuthHelper from '../../kubernetes/KubeAuthHelper';

import { DevfileTaskExecutor } from '../devfileTaskExecutor';

jest.mock('@kubernetes/client-node', () => ({
    KubeConfig: jest.fn(),
    CoreV1Api: jest.fn(),
    Exec: jest.fn()
}));

jest.mock('../../kubernetes/KubeAuthHelper', () => ({
    findWorkspacePodAndContainer: jest.fn()
}));

const mockReadNamespacedPod = jest.fn();
const mockExec = jest.fn();

const mockFindWorkspacePodAndContainer =
    KubeAuthHelper.findWorkspacePodAndContainer as jest.Mock;

describe('DevfileTaskExecutor', () => {
    let executor: DevfileTaskExecutor;
    let kubeConfig: any;
    let socket: EventEmitter;

    const connection = {
        workspaceName: 'test-workspace',
        namespace: 'test-namespace',
        devworkspaceId: 'test-devworkspace',
        projectFolder: '/projects/my-project'
    } as any;

    const podName = 'test-workspace-pod';
    const component = 'tools';

    const pod = {
        spec: {
            containers: [
                { name: 'tools' },
                { name: 'editor' }
            ]
        }
    };

    const flushPromises = async (): Promise<void> => {
        await new Promise(resolve => setImmediate(resolve));
    };

    const waitForExec = async (): Promise<void> => {
        for (let i = 0; i < 20 && mockExec.mock.calls.length === 0; i++) {
            await flushPromises();
        }

        expect(mockExec).toHaveBeenCalled();
    };

    const subscribeToClose = (
        terminal: vscode.Pseudoterminal,
        listener: (exitCode: number | void) => void
    ): void => {
        if (!terminal.onDidClose) {
            throw new Error('Terminal close event is unavailable.');
        }

        terminal.onDidClose(listener);
    };

    const subscribeToWrite = (
        terminal: vscode.Pseudoterminal,
        listener: (data: string) => void
    ): void => {
        terminal.onDidWrite(listener);
    };

    const getStatusCallback = () =>
        mockExec.mock.calls[0][8] as (status: k8s.V1Status) => void;

    const createTerminal = (
        command = 'npm run build',
        workdir = '${PROJECT_SOURCE}',
        targetComponent = component,
        env?: any[]
    ) => executor.createPseudoterminal(
        command,
        workdir,
        targetComponent,
        env
    );

    beforeEach(() => {
        jest.clearAllMocks();

        (vscode.EventEmitter as unknown as jest.Mock).mockImplementation(() => {
            const listeners: Array<(value: any) => void> = [];

            return {
                event: (listener: (value: any) => void) => {
                    listeners.push(listener);
                    return { dispose: jest.fn() };
                },
                fire: (value: any) => {
                    listeners.forEach(listener => listener(value));
                },
                dispose: jest.fn()
            };
        });

        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            configurable: true,
            get: () => [{
                uri: { path: '/workspace/project' }
            }]
        });

        socket = new EventEmitter();
        (socket as any).close = jest.fn();

        kubeConfig = {
            makeApiClient: jest.fn().mockReturnValue({
                readNamespacedPod: mockReadNamespacedPod
            })
        };

        mockReadNamespacedPod.mockResolvedValue(pod);

        mockFindWorkspacePodAndContainer.mockResolvedValue({
            podName,
            containerName: component
        });

        (k8s.Exec as jest.Mock).mockImplementation(() => ({
            exec: mockExec
        }));

        mockExec.mockResolvedValue(socket);

        executor = new DevfileTaskExecutor(
            connection,
            jest.fn().mockResolvedValue(kubeConfig)
        );
    });

    describe('command execution', () => {
        it('creates a pseudoterminal', () => {
            const terminal = createTerminal();

            expect(terminal).toBeDefined();
            expect(terminal.open).toBeInstanceOf(Function);
            expect(terminal.close).toBeInstanceOf(Function);
        });

        it('executes the command in the requested container', async () => {
            const terminal = createTerminal();

            terminal.open(undefined);
            await waitForExec();

            expect(mockFindWorkspacePodAndContainer).toHaveBeenCalledWith(
                kubeConfig,
                connection.namespace,
                connection.devworkspaceId
            );

            expect(mockReadNamespacedPod).toHaveBeenCalledWith({
                name: podName,
                namespace: connection.namespace
            });

            expect(mockExec.mock.calls[0][2]).toBe(component);
            expect(mockExec.mock.calls[0][3]).toEqual([
                '/bin/sh',
                '-c',
                expect.stringContaining('npm run build')
            ]);
        });

        it('resolves Devfile working directory variables', async () => {
            const terminal = createTerminal(
                'npm run build',
                '${PROJECT_SOURCE}/src'
            );

            terminal.open(undefined);
            await waitForExec();

            const shellCommand = mockExec.mock.calls[0][3][2];

            expect(shellCommand).toContain(
                "cd -- '/projects/my-project/src'"
            );
        });

        it('passes Devfile environment variables to the command', async () => {
            const terminal = createTerminal(
                'npm run build',
                '${PROJECT_SOURCE}',
                component,
                [
                    { name: 'NODE_ENV', value: 'development' },
                    { name: 'PORT', value: '3000' }
                ]
            );

            terminal.open(undefined);
            await waitForExec();

            const shellCommand = mockExec.mock.calls[0][3][2];

            expect(shellCommand).toContain(
                "export NODE_ENV='development'"
            );
            expect(shellCommand).toContain(
                "export PORT='3000'"
            );
        });

        it('rejects execution when the requested component is unavailable', async () => {
            const terminal = createTerminal(
                'npm run build',
                '${PROJECT_SOURCE}',
                'unknown-container'
            );

            const closeListener = jest.fn();
            subscribeToClose(terminal, closeListener);

            terminal.open(undefined);
            await flushPromises();

            expect(mockExec).not.toHaveBeenCalled();
            expect(closeListener).toHaveBeenCalledWith(1);
        });
    });

    describe('terminal output and completion', () => {
        it('forwards stdout and stderr to the terminal', async () => {
            const terminal = createTerminal();
            const writeListener = jest.fn();

            subscribeToWrite(terminal, writeListener);

            terminal.open(undefined);
            await waitForExec();

            mockExec.mock.calls[0][4].write('Build successful');
            mockExec.mock.calls[0][5].write('Build warning');

            expect(writeListener).toHaveBeenCalledWith('Build successful');
            expect(writeListener).toHaveBeenCalledWith('Build warning');
        });

        it('reports successful execution with exit code 0', async () => {
            const terminal = createTerminal();
            const closeListener = jest.fn();

            subscribeToClose(terminal, closeListener);

            terminal.open(undefined);
            await waitForExec();

            getStatusCallback()({
                status: 'Success'
            } as k8s.V1Status);

            expect(closeListener).toHaveBeenCalledWith(0);
        });

        it('reports the Kubernetes command failure exit code', async () => {
            const terminal = createTerminal();
            const closeListener = jest.fn();

            subscribeToClose(terminal, closeListener);

            terminal.open(undefined);
            await waitForExec();

            getStatusCallback()({
                status: 'Failure',
                details: {
                    causes: [{
                        reason: 'ExitCode',
                        message: '2'
                    }]
                }
            } as k8s.V1Status);

            expect(closeListener).toHaveBeenCalledWith(2);
        });

        it('reports Kubernetes connection errors', async () => {
            executor = new DevfileTaskExecutor(
                connection,
                jest.fn().mockRejectedValue(
                    new Error('Kubernetes connection failed')
                )
            );

            const terminal = createTerminal();
            const closeListener = jest.fn();
            const writeListener = jest.fn();

            subscribeToClose(terminal, closeListener);
            subscribeToWrite(terminal, writeListener);

            terminal.open(undefined);
            await flushPromises();

            expect(writeListener).toHaveBeenCalledWith(
                expect.stringContaining('Kubernetes connection failed')
            );

            expect(closeListener).toHaveBeenCalledWith(1);
        });
    });

    describe('cancellation', () => {
        it('stops execution when the terminal is closed during connection setup', async () => {
            let resolveConfig!: (config: any) => void;

            executor = new DevfileTaskExecutor(
                connection,
                jest.fn(() => new Promise(resolve => {
                    resolveConfig = resolve;
                }))
            );

            const terminal = createTerminal();

            terminal.open(undefined);
            terminal.close();

            resolveConfig(kubeConfig);
            await flushPromises();

            expect(mockFindWorkspacePodAndContainer).not.toHaveBeenCalled();
            expect(mockExec).not.toHaveBeenCalled();
        });
    });
});
