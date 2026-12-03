import * as k8s from '@kubernetes/client-node';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

import { K8sFlattenedDevfileReader } from '../k8sFlattenedDevfileReader';

jest.mock('@kubernetes/client-node', () => ({
    CoreV1Api: jest.fn(),
    Exec: jest.fn()
}));

jest.mock('../../util/Logger', () => ({
    Logger: {
        getInstance: () => ({
            debug: jest.fn(),
            info: jest.fn(),
            error: jest.fn()
        })
    }
}));

describe('K8sFlattenedDevfileReader', () => {
    let reader: K8sFlattenedDevfileReader;
    let mockGetKubeConfig: jest.Mock;
    let mockListNamespacedPod: jest.Mock;
    let mockExec: jest.Mock;
    let mockSocket: EventEmitter;

    const podName = 'workspace-pod';
    const containerName = 'tools';
    const devfilePath = '/tmp/flattened-devfile.yaml';

    const createPod = (envPath?: string): k8s.V1Pod => ({
        metadata: {
            name: podName
        },
        status: {
            phase: 'Running'
        },
        spec: {
            containers: [
                {
                    name: containerName,
                    env: envPath
                        ? [{
                            name: 'DEVWORKSPACE_FLATTENED_DEVFILE',
                            value: envPath
                        }]
                        : []
                }
            ]
        }
    } as k8s.V1Pod);

    beforeEach(() => {
        jest.clearAllMocks();

        mockListNamespacedPod = jest.fn();
        mockExec = jest.fn();
        mockGetKubeConfig = jest.fn();

        mockSocket = new EventEmitter();
        (mockSocket as any).close = jest.fn();

        const kubeConfig = {
            makeApiClient: jest.fn().mockReturnValue({
                listNamespacedPod: mockListNamespacedPod
            })
        };

        mockGetKubeConfig.mockResolvedValue(kubeConfig);

        (k8s.Exec as jest.Mock).mockImplementation(() => ({
            exec: mockExec
        }));

        reader = new K8sFlattenedDevfileReader(
            mockGetKubeConfig,
            'test-namespace',
            'test-workspace'
        );
    });

    function mockSuccessfulExec(output: string): void {
        mockExec.mockImplementation(
            async (
                _namespace,
                _pod,
                _container,
                _command,
                stdout: PassThrough,
                _stderr,
                _stdin,
                _tty,
                statusCallback
            ) => {
                const socket = new EventEmitter();
                (socket as any).close = jest.fn();

                process.nextTick(() => {
                    stdout.write(output);
                    statusCallback({ status: 'Success' });
                    socket.emit('close');
                });

                return socket;
            }
        );
    }

    it('should read and parse the flattened Devfile', async () => {
        const yaml = `
components:
  - name: tools
    container:
      image: node:20
`;

        mockListNamespacedPod.mockResolvedValue({
            items: [createPod(devfilePath)]
        });

        mockSuccessfulExec(yaml);

        const result = await reader.get();

        expect(result).toMatchObject({
            components: [
                {
                    name: 'tools'
                }
            ]
        });

        expect(mockExec).toHaveBeenCalledWith(
            'test-namespace',
            podName,
            containerName,
            ['cat', devfilePath],
            expect.any(PassThrough),
            expect.any(PassThrough),
            null,
            false,
            expect.any(Function)
        );
    });

    it('should discover the Devfile path using printenv when missing from Pod specification', async () => {
        mockListNamespacedPod.mockResolvedValue({
            items: [createPod()]
        });

        mockExec.mockImplementation(
            async (
                _namespace,
                _pod,
                _container,
                command,
                stdout: PassThrough,
                _stderr,
                _stdin,
                _tty,
                statusCallback
            ) => {
                const socket = new EventEmitter();

                process.nextTick(() => {
                    stdout.write(
                        command[0] === 'printenv'
                            ? `${devfilePath}\n`
                            : 'components: []'
                    );

                    statusCallback({ status: 'Success' });
                    socket.emit('close');
                });

                return socket;
            }
        );

        const result = await reader.get();

        expect(result).toMatchObject({
            components: []
        });

        expect(mockExec).toHaveBeenCalledWith(
            'test-namespace',
            podName,
            containerName,
            ['printenv', 'DEVWORKSPACE_FLATTENED_DEVFILE'],
            expect.any(PassThrough),
            expect.any(PassThrough),
            null,
            false,
            expect.any(Function)
        );
    });

    it('should reject when there is not exactly one running pod', async () => {
        mockListNamespacedPod.mockResolvedValue({
            items: []
        });

        await expect(reader.getRaw()).rejects.toThrow(
            'Expected one running DevWorkspace pod, found 0.'
        );

        mockListNamespacedPod.mockResolvedValue({
            items: [createPod(), createPod()]
        });

        await expect(reader.getRaw()).rejects.toThrow(
            'Expected one running DevWorkspace pod, found 2.'
        );
    });

    it('should reject when the flattened Devfile is empty', async () => {
        mockListNamespacedPod.mockResolvedValue({
            items: [createPod(devfilePath)]
        });

        mockSuccessfulExec('   \n');

        await expect(reader.get()).rejects.toThrow(
            'Flattened Devfile is empty.'
        );
    });

    it('should reject invalid YAML', async () => {
        mockListNamespacedPod.mockResolvedValue({
            items: [createPod(devfilePath)]
        });

        mockSuccessfulExec('components: [invalid');

        await expect(reader.get()).rejects.toThrow();
    });

    it('should reject when the Devfile cannot be discovered or read', async () => {
        mockListNamespacedPod.mockResolvedValue({
            items: [createPod()]
        });

        mockExec.mockRejectedValue(new Error('Container unavailable'));

        await expect(reader.getRaw()).rejects.toThrow(
            'Unable to discover flattened Devfile path in any workspace container.'
        );

        mockListNamespacedPod.mockResolvedValue({
            items: [createPod(devfilePath)]
        });

        mockExec.mockRejectedValue(new Error('File not found'));

        await expect(reader.getRaw()).rejects.toThrow('File not found');
    });
});
