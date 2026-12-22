import { vi, describe, it, expect, beforeEach, afterEach, MockedObject } from "vitest";
import { Test, TestingModule } from "@nestjs/testing";
import { ClsService } from "nestjs-cls";
import { NotificationServices } from "../notification.service";
import { NotificationRepository } from "../../repositories/notification.repository";
import { Notification } from "../../entities/notification";
import { JsonApiService } from "../../../../core/jsonapi/services/jsonapi.service";
import { WebSocketService } from "../../../../core/websocket/services/websocket.service";
import { NOTIFICATIONS_READ_EVENT } from "../notification.service";

describe("NotificationServices", () => {
  let service: NotificationServices;
  let notificationRepository: MockedObject<NotificationRepository>;
  let jsonApiService: MockedObject<JsonApiService>;
  let webSocketService: { sendMessageToUser: ReturnType<typeof vi.fn> };

  const TEST_IDS = {
    userId: "550e8400-e29b-41d4-a716-446655440000",
    notificationId1: "660e8400-e29b-41d4-a716-446655440001",
    notificationId2: "770e8400-e29b-41d4-a716-446655440002",
  };

  const MOCK_DATE = new Date("2026-01-01T00:00:00.000Z");

  const MOCK_NOTIFICATIONS: Notification[] = [
    {
      id: TEST_IDS.notificationId1,
      type: "notifications",
      createdAt: MOCK_DATE,
      updatedAt: MOCK_DATE,
      notificationType: "test",
      message: "Notification 1",
      isRead: false,
    },
    {
      id: TEST_IDS.notificationId2,
      type: "notifications",
      createdAt: MOCK_DATE,
      updatedAt: MOCK_DATE,
      notificationType: "test",
      message: "Notification 2",
      isRead: true,
    },
  ];

  const createMockNotificationRepository = () => ({
    findForUser: vi.fn(),
    findByIdForUser: vi.fn(),
    markAsRead: vi.fn(),
    archive: vi.fn(),
    createNotification: vi.fn(),
    createIdempotent: vi.fn(),
    createIdempotentOrThrow: vi.fn(),
    delete: vi.fn(),
  });

  const createMockJsonApiService = () => ({
    buildSingle: vi.fn(),
    buildList: vi.fn(),
    buildError: vi.fn(),
  });

  beforeEach(async () => {
    vi.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationServices,
        { provide: NotificationRepository, useValue: createMockNotificationRepository() },
        { provide: JsonApiService, useValue: createMockJsonApiService() },
        { provide: ClsService, useValue: { get: vi.fn(), set: vi.fn(), has: vi.fn().mockReturnValue(false) } },
        { provide: WebSocketService, useValue: { sendMessageToUser: vi.fn().mockResolvedValue(undefined) } },
      ],
    }).compile();

    service = module.get<NotificationServices>(NotificationServices);
    notificationRepository = module.get(NotificationRepository) as MockedObject<NotificationRepository>;
    jsonApiService = module.get(JsonApiService) as MockedObject<JsonApiService>;
    webSocketService = module.get(WebSocketService) as any;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("constructor", () => {
    it("should create the service", () => {
      expect(service).toBeDefined();
    });
  });

  describe("findForUser", () => {
    it("should find notifications with pagination", async () => {
      // Arrange
      const mockJsonApiResponse = { data: MOCK_NOTIFICATIONS };
      notificationRepository.findForUser.mockResolvedValue(MOCK_NOTIFICATIONS);
      jsonApiService.buildList.mockResolvedValue(mockJsonApiResponse);

      // Act
      const result = await service.findForUser({ query: {}, userId: TEST_IDS.userId });

      // Assert
      expect(notificationRepository.findForUser).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        isArchived: undefined,
        cursor: expect.anything(),
      });
      expect(jsonApiService.buildList).toHaveBeenCalled();
      expect(result).toBe(mockJsonApiResponse);
    });

    it("should build the list with the descriptor model", async () => {
      notificationRepository.findForUser.mockResolvedValue([]);
      jsonApiService.buildList.mockResolvedValue({ data: [] });

      await service.findForUser({ query: {}, userId: TEST_IDS.userId });

      expect(jsonApiService.buildList).toHaveBeenCalledWith(
        expect.objectContaining({ type: "notifications", nodeName: "notification" }),
        [],
        expect.anything(),
      );
    });

    it("should filter by isArchived when provided", async () => {
      // Arrange
      notificationRepository.findForUser.mockResolvedValue([]);
      jsonApiService.buildList.mockResolvedValue({ data: [] });

      // Act
      await service.findForUser({ query: {}, userId: TEST_IDS.userId, isArchived: true });

      // Assert
      expect(notificationRepository.findForUser).toHaveBeenCalledWith(
        expect.objectContaining({
          isArchived: true,
        }),
      );
    });

    it("should handle pagination query parameters", async () => {
      // Arrange
      const query = { page: { size: 10, after: "cursor123" } };
      notificationRepository.findForUser.mockResolvedValue([]);
      jsonApiService.buildList.mockResolvedValue({ data: [] });

      // Act
      await service.findForUser({ query, userId: TEST_IDS.userId });

      // Assert
      expect(notificationRepository.findForUser).toHaveBeenCalled();
    });

    it("should propagate errors from repository", async () => {
      // Arrange
      notificationRepository.findForUser.mockRejectedValue(new Error("Database error"));

      // Act & Assert
      await expect(service.findForUser({ query: {}, userId: TEST_IDS.userId })).rejects.toThrow("Database error");
    });
  });

  describe("findByIdForUser", () => {
    it("should find notification by ID", async () => {
      // Arrange
      const mockNotification = MOCK_NOTIFICATIONS[0];
      const mockJsonApiResponse = { data: mockNotification };
      notificationRepository.findByIdForUser.mockResolvedValue(mockNotification);
      jsonApiService.buildSingle.mockResolvedValue(mockJsonApiResponse);

      // Act
      const result = await service.findByIdForUser({
        notificationId: TEST_IDS.notificationId1,
        userId: TEST_IDS.userId,
      });

      // Assert
      expect(notificationRepository.findByIdForUser).toHaveBeenCalledWith({
        notificationId: TEST_IDS.notificationId1,
        userId: TEST_IDS.userId,
      });
      expect(jsonApiService.buildSingle).toHaveBeenCalled();
      expect(result).toBe(mockJsonApiResponse);
    });

    it("should propagate errors from repository", async () => {
      // Arrange
      notificationRepository.findByIdForUser.mockRejectedValue(new Error("Not found"));

      // Act & Assert
      await expect(
        service.findByIdForUser({
          notificationId: TEST_IDS.notificationId1,
          userId: TEST_IDS.userId,
        }),
      ).rejects.toThrow("Not found");
    });
  });

  describe("markAsRead", () => {
    it("tells every open connection of the user which notifications were read", async () => {
      const notificationIds = [TEST_IDS.notificationId1, TEST_IDS.notificationId2];
      notificationRepository.markAsRead.mockResolvedValue(undefined);

      await service.markAsRead({ userId: TEST_IDS.userId, notificationIds });

      expect(webSocketService.sendMessageToUser).toHaveBeenCalledWith(TEST_IDS.userId, NOTIFICATIONS_READ_EVENT, {
        ids: notificationIds,
      });
    });

    it("sends nothing when no ids were marked", async () => {
      notificationRepository.markAsRead.mockResolvedValue(undefined);

      await service.markAsRead({ userId: TEST_IDS.userId, notificationIds: [] });

      expect(webSocketService.sendMessageToUser).not.toHaveBeenCalled();
    });

    it("still succeeds when the websocket push fails", async () => {
      notificationRepository.markAsRead.mockResolvedValue(undefined);
      webSocketService.sendMessageToUser.mockRejectedValue(new Error("socket down"));

      await expect(
        service.markAsRead({ userId: TEST_IDS.userId, notificationIds: [TEST_IDS.notificationId1] }),
      ).resolves.toBeUndefined();
    });

    it("should mark notifications as read", async () => {
      // Arrange
      const notificationIds = [TEST_IDS.notificationId1, TEST_IDS.notificationId2];
      notificationRepository.markAsRead.mockResolvedValue(undefined);

      // Act
      const result = await service.markAsRead({
        userId: TEST_IDS.userId,
        notificationIds,
      });

      // Assert
      expect(notificationRepository.markAsRead).toHaveBeenCalledWith({
        userId: TEST_IDS.userId,
        notificationIds,
      });
      expect(result).toBeUndefined();
    });

    it("should handle empty notification IDs array", async () => {
      // Arrange
      notificationRepository.markAsRead.mockResolvedValue(undefined);

      // Act
      const result = await service.markAsRead({
        userId: TEST_IDS.userId,
        notificationIds: [],
      });

      // Assert
      expect(result).toBeUndefined();
    });

    it("should propagate errors from repository", async () => {
      // Arrange
      notificationRepository.markAsRead.mockRejectedValue(new Error("Update failed"));

      // Act & Assert
      await expect(
        service.markAsRead({
          userId: TEST_IDS.userId,
          notificationIds: [TEST_IDS.notificationId1],
        }),
      ).rejects.toThrow("Update failed");
    });
  });

  describe("archive", () => {
    it("should archive a notification", async () => {
      // Arrange
      notificationRepository.archive.mockResolvedValue(undefined);

      // Act
      await service.archive({ notificationId: TEST_IDS.notificationId1, userId: TEST_IDS.userId });

      // Assert
      expect(notificationRepository.archive).toHaveBeenCalledWith({
        notificationId: TEST_IDS.notificationId1,
        userId: TEST_IDS.userId,
      });
    });

    it("should propagate errors from repository", async () => {
      // Arrange
      notificationRepository.archive.mockRejectedValue(new Error("Archive failed"));

      // Act & Assert
      await expect(
        service.archive({ notificationId: TEST_IDS.notificationId1, userId: TEST_IDS.userId }),
      ).rejects.toThrow("Archive failed");
    });
  });

  describe("createIdempotentOrThrow", () => {
    const params = {
      notificationType: "task_assigned",
      userId: TEST_IDS.userId,
      actorId: "actor",
      targets: [{ id: "t1", label: "Task" }],
      message: "Print the handouts",
      actionUrl: "/tasks?task=t1",
      idempotencyKey: "todos-j1-user",
    };

    it("delegates to the repository and returns its result", async () => {
      notificationRepository.createIdempotentOrThrow.mockResolvedValue({ created: true, id: "n1" });

      await expect(service.createIdempotentOrThrow(params)).resolves.toEqual({ created: true, id: "n1" });
      expect(notificationRepository.createIdempotentOrThrow).toHaveBeenCalledWith(params);
    });

    it("propagates the repository's throw when nothing was written", async () => {
      notificationRepository.createIdempotentOrThrow.mockRejectedValue(new Error("no row"));

      await expect(service.createIdempotentOrThrow(params)).rejects.toThrow("no row");
    });
  });
});
