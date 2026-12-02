/**
 * MQTT Provider Tests
 */
import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MQTTProvider, useMQTT, useTenantUpdates } from '../MQTTProvider';

// Mock MQTT client
const mockMqttClient = {
  on: vi.fn(),
  subscribe: vi.fn(),
  unsubscribe: vi.fn(),
  publish: vi.fn(),
  end: vi.fn(),
  options: { clientId: 'test-client' }
};

// Mock mqtt module
vi.mock('mqtt', () => {
  const connect = vi.fn(() => mockMqttClient);
  return { connect, default: { connect } };
});

// Mock AuthProvider (o componente importa via alias '@/', o teste via caminho relativo)
const authMock = vi.hoisted(() => ({ useAuth: vi.fn() }));
vi.mock('../AuthProvider', () => ({ useAuth: authMock.useAuth }));
vi.mock('@/providers/AuthProvider', () => ({ useAuth: authMock.useAuth }));

// Test component that uses MQTT
function TestMQTTComponent() {
  const mqtt = useMQTT();
  return (
    <div>
      <div data-testid="connection-status">
        {mqtt.isConnected ? 'Connected' : 'Disconnected'}
      </div>
    </div>
  );
}

// Test component that uses tenant updates
function TestTenantUpdatesComponent({ tenantId }: { tenantId: string }) {
  const updates = useTenantUpdates(tenantId);
  return (
    <div>
      <div data-testid="updates-count">{updates.length}</div>
      {updates.map((update, index) => (
        <div key={index} data-testid={`update-${index}`}>
          {update.type}: {JSON.stringify(update.data)}
        </div>
      ))}
    </div>
  );
}

describe('MQTTProvider', () => {
  const mockConfig = {
    url: 'ws://localhost:4001/mqtt',
    username: 'test-user',
    password: 'test-password',
    encryptionKey: '64-char-hex-encryption-key-for-testing-purposes-only-not-secure',
    signingKey: '64-char-hex-signing-key-for-testing-purposes-only-not-secure'
  };

  const mockUser = {
    id: 'user-123',
    email: 'test@example.com',
    username: 'testuser'
  };

  beforeEach(() => {
    vi.clearAllMocks();
    
    // Mock useAuth to return authenticated user
    authMock.useAuth.mockReturnValue({
      user: mockUser,
      token: 'test-token'
    });

    // Reset MQTT client mock
    mockMqttClient.on.mockImplementation((event, callback) => {
      if (event === 'connect') {
        // Simulate immediate connection
        setTimeout(() => callback(), 0);
      }
      return mockMqttClient;
    });

    mockMqttClient.subscribe.mockImplementation((_topic: string, options: unknown, callback: unknown) => {
      if (typeof options === 'function') {
        (options as (e: Error | null) => void)(null);
      } else if (typeof callback === 'function') {
        (callback as (e: Error | null) => void)(null);
      }
      return mockMqttClient;
    });
  });

  afterEach(() => {
    // Mantém a implementação de useAuth entre describes; limpa apenas chamadas.
    vi.clearAllMocks();
  });

  it('should provide MQTT context when config is available', async () => {
    render(
      <MQTTProvider config={mockConfig}>
        <TestMQTTComponent />
      </MQTTProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('connection-status')).toHaveTextContent('Connected');
    });
  });

  it('should not connect when no config is provided', () => {
    render(
      <MQTTProvider config={undefined}>
        <TestMQTTComponent />
      </MQTTProvider>
    );

    expect(screen.getByTestId('connection-status')).toHaveTextContent('Disconnected');
  });

  it('should not connect when user is not authenticated', () => {
    authMock.useAuth.mockReturnValue({
      user: null,
      token: null
    });

    render(
      <MQTTProvider config={mockConfig}>
        <TestMQTTComponent />
      </MQTTProvider>
    );

    expect(screen.getByTestId('connection-status')).toHaveTextContent('Disconnected');
  });

  it('should handle tenant updates subscription', async () => {
    const tenantId = 'tenant-123';

    render(
      <MQTTProvider config={mockConfig}>
        <TestTenantUpdatesComponent tenantId={tenantId} />
      </MQTTProvider>
    );

    await waitFor(() => {
      // Verify subscription calls
      expect(mockMqttClient.subscribe).toHaveBeenCalledWith(
        `noxy/tenant/${tenantId}/servers/updates`,
        { qos: 1 },
        expect.any(Function)
      );
      expect(mockMqttClient.subscribe).toHaveBeenCalledWith(
        `noxy/tenant/${tenantId}/resources/updates`,
        { qos: 1 },
        expect.any(Function)
      );
      expect(mockMqttClient.subscribe).toHaveBeenCalledWith(
        `noxy/tenant/${tenantId}/members/updates`,
        { qos: 1 },
        expect.any(Function)
      );
    });

    expect(screen.getByTestId('updates-count')).toHaveTextContent('0');
  });

  it('should process incoming MQTT messages', async () => {
    const tenantId = 'tenant-123';
    let messageHandler: ((topic: string, payload: Buffer) => void) | undefined;

    // Capture the message handler
    mockMqttClient.on.mockImplementation((event, callback) => {
      if (event === 'connect') {
        setTimeout(() => callback(), 0);
      } else if (event === 'message') {
        messageHandler = callback;
      }
      return mockMqttClient;
    });

    render(
      <MQTTProvider config={mockConfig}>
        <TestTenantUpdatesComponent tenantId={tenantId} />
      </MQTTProvider>
    );

    await waitFor(() => {
      expect(mockMqttClient.subscribe).toHaveBeenCalledTimes(4);
    });

    // Simulate receiving a message
    if (messageHandler) {
      // Monta o payload no formato esperado pelo decryptData: base64(XOR(original, key))
      const key = mockConfig.encryptionKey.slice(0, 64);
      const original = JSON.stringify({ id: 'server-456', name: 'Test Server' });
      let xorPayload = '';
      for (let i = 0; i < original.length; i++) {
        xorPayload += String.fromCharCode(original.charCodeAt(i) ^ key.charCodeAt(i % key.length));
      }
      const mockMessage = {
        type: 'server_created',
        timestamp: new Date().toISOString(),
        data: {
          encrypted: btoa(xorPayload),
          iv: 'mock-iv',
          tag: 'mock-tag'
        },
        signature: 'mock-signature',
        tenantId: tenantId
      };

      await act(async () => {
        messageHandler!(
          `noxy/tenant/${tenantId}/servers/updates`,
          Buffer.from(JSON.stringify(mockMessage))
        );
      });

      await waitFor(() => {
        expect(screen.getByTestId('updates-count')).toHaveTextContent('1');
        expect(screen.getByTestId('update-0')).toHaveTextContent('server_created');
      });
    }
  });

  it('should unsubscribe when component unmounts', async () => {
    const tenantId = 'tenant-123';

    const { rerender } = render(
      <MQTTProvider config={mockConfig}>
        <TestTenantUpdatesComponent tenantId={tenantId} />
      </MQTTProvider>
    );

    await waitFor(() => {
      expect(mockMqttClient.subscribe).toHaveBeenCalledTimes(4);
    });

    // Aguarda conclusão assíncrona das assinaturas antes do cleanup
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Desmonta o assinante (child) — o cleanup deve disparar unsubscribe
    rerender(
      <MQTTProvider config={mockConfig}>
        {null}
      </MQTTProvider>
    );

    await waitFor(() => {
      expect(mockMqttClient.unsubscribe).toHaveBeenCalledWith(
        `noxy/tenant/${tenantId}/servers/updates`,
        expect.any(Function)
      );
    });
  });

  it('should handle connection errors gracefully', async () => {
    // Mock connection error
    mockMqttClient.on.mockImplementation((event, callback) => {
      if (event === 'error') {
        setTimeout(() => callback(new Error('Connection failed')), 0);
      }
      return mockMqttClient;
    });

    // Mock console.error to prevent error output in tests
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(
      <MQTTProvider config={mockConfig}>
        <TestMQTTComponent />
      </MQTTProvider>
    );

    await waitFor(() => {
      expect(consoleSpy).toHaveBeenCalledWith(
        '[NoxyMQTT] Client error:',
        expect.any(Error)
      );
    });

    consoleSpy.mockRestore();
  });

  it('should validate message signatures', async () => {
    const tenantId = 'tenant-123';
    let messageHandler: ((topic: string, payload: Buffer) => void) | undefined;

    mockMqttClient.on.mockImplementation((event, callback) => {
      if (event === 'connect') {
        setTimeout(() => callback(), 0);
      } else if (event === 'message') {
        messageHandler = callback;
      }
      return mockMqttClient;
    });

    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    render(
      <MQTTProvider config={mockConfig}>
        <TestTenantUpdatesComponent tenantId={tenantId} />
      </MQTTProvider>
    );

    await waitFor(() => {
      expect(messageHandler).toBeDefined();
    });

    // Send message with invalid signature
    if (messageHandler) {
      const invalidMessage = {
        type: 'server_created',
        timestamp: new Date().toISOString(),
        data: { encrypted: 'test', iv: 'test', tag: 'test' },
        signature: '', // Invalid signature
        tenantId: tenantId
      };

      act(() => {
        messageHandler!(
          `noxy/tenant/${tenantId}/servers/updates`,
          Buffer.from(JSON.stringify(invalidMessage))
        );
      });

      await waitFor(() => {
        expect(consoleSpy).toHaveBeenCalledWith(
          '[NoxyMQTT] Invalid message signature, ignoring'
        );
        expect(screen.getByTestId('updates-count')).toHaveTextContent('0');
      });
    }

    consoleSpy.mockRestore();
  });
});

describe('useMQTT hook', () => {
  it('should throw error when used outside provider', () => {
    const TestComponent = () => {
      useMQTT();
      return <div>Test</div>;
    };

    expect(() => render(<TestComponent />)).toThrow(
      'useMQTT must be used within an MQTTProvider'
    );
  });
});

describe('useTenantUpdates hook', () => {
  it('should handle null tenantId', () => {
    const TestComponent = () => {
      const updates = useTenantUpdates(null);
      return <div data-testid="updates-count">{updates.length}</div>;
    };

    render(
      <MQTTProvider config={undefined}>
        <TestComponent />
      </MQTTProvider>
    );

    expect(screen.getByTestId('updates-count')).toHaveTextContent('0');
  });
});