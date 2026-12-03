import { DevfileTaskProvider } from '../devfileTaskProvider';
import { K8sFlattenedDevfileReader } from '../k8sFlattenedDevfileReader';

jest.mock('../k8sFlattenedDevfileReader', () => ({
    K8sFlattenedDevfileReader: jest.fn()
}));

jest.mock('../devfileTaskExecutor', () => ({
    DevfileTaskExecutor: jest.fn().mockImplementation(() => ({
        createPseudoterminal: jest.fn()
    }))
}));

jest.mock('../../util/Logger', () => ({
    Logger: {
        getInstance: () => ({
            info: jest.fn(),
            error: jest.fn()
        })
    }
}));

describe('DevfileTaskProvider', () => {
    let provider: DevfileTaskProvider;
    let mockGetDevfile: jest.Mock;

    beforeEach(() => {
        jest.clearAllMocks();

        mockGetDevfile = jest.fn();

        (K8sFlattenedDevfileReader as jest.Mock).mockImplementation(() => ({
            get: mockGetDevfile
        }));

        provider = new DevfileTaskProvider(
            {
                namespace: 'test-namespace',
                devworkspaceId: 'test-workspace'
            } as any,
            jest.fn() as any
        );
    });

    it('should create tasks from valid Devfile exec commands', async () => {
        mockGetDevfile.mockResolvedValue({
            commands: [
                {
                    id: 'build',
                    exec: {
                        commandLine: 'npm run build',
                        component: 'tools'
                    }
                }
            ]
        });

        const tasks = await provider.provideTasks();

        expect(tasks).toHaveLength(1);
        expect(tasks[0].name).toBe('build');
        expect(tasks[0].definition).toMatchObject({
            type: 'devfile',
            command: 'npm run build',
            component: 'tools',
            workdir: '${PROJECT_SOURCE}'
        });
    });

    it('should skip invalid and unsupported commands', async () => {
        mockGetDevfile.mockResolvedValue({
            commands: [
                // Missing command line
                {
                    id: 'invalid',
                    exec: { component: 'tools' }
                },
                // Missing component
                {
                    id: 'no-component',
                    exec: { commandLine: 'npm build' }
                },
                // Imported command
                {
                    id: 'imported',
                    attributes: {
                        'controller.devfile.io/imported-by': 'some-import'
                    },
                    exec: {
                        commandLine: 'npm test',
                        component: 'tools'
                    }
                },
                // Internal SSH agent command
                {
                    id: 'init-ssh-agent-command-1',
                    exec: {
                        commandLine: 'ssh-agent',
                        component: 'tools'
                    }
                },
                // Valid command
                {
                    id: 'test',
                    exec: {
                        commandLine: 'npm test',
                        component: 'tools'
                    }
                }
            ]
        });

        const tasks = await provider.provideTasks();

        expect(tasks).toHaveLength(1);
        expect(tasks[0].name).toBe('test');
    });

    it('should use command label and working directory when provided', async () => {
        mockGetDevfile.mockResolvedValue({
            commands: [
                {
                    id: 'build',
                    exec: {
                        label: 'Build Application',
                        commandLine: 'npm run build',
                        component: 'tools',
                        workingDir: '/projects/app'
                    }
                }
            ]
        });

        const tasks = await provider.provideTasks();

        expect(tasks[0].name).toBe('Build Application');
        expect(tasks[0].definition).toMatchObject({
            workdir: '/projects/app'
        });
    });

    it('should cache tasks and avoid fetching the Devfile repeatedly', async () => {
        mockGetDevfile.mockResolvedValue({
            commands: [
                {
                    id: 'build',
                    exec: {
                        commandLine: 'npm run build',
                        component: 'tools'
                    }
                }
            ]
        });

        const firstResult = await provider.provideTasks();
        const secondResult = await provider.provideTasks();

        expect(firstResult).toBe(secondResult);
        expect(mockGetDevfile).toHaveBeenCalledTimes(1);
    });

    it('should retry task loading when the initial fetch fails', async () => {
        mockGetDevfile
            .mockRejectedValueOnce(new Error('Unable to read Devfile'))
            .mockResolvedValueOnce({
                commands: [
                    {
                        id: 'build',
                        exec: {
                            commandLine: 'npm run build',
                            component: 'tools'
                        }
                    }
                ]
            });

        await expect(provider.provideTasks()).rejects.toThrow(
            'Unable to read Devfile'
        );

        const tasks = await provider.provideTasks();

        expect(tasks).toHaveLength(1);
        expect(mockGetDevfile).toHaveBeenCalledTimes(2);
    });
});
