import { createReport, getReports, getReportsUser, getReportsUserID, gradeAgainstQuiz } from "../../controllers/reportController.js";
import Report from "../../models/Report.js";
import UserQuiz from "../../models/User.js";
import XPLog from "../../models/XPLog.js";
import Quiz from "../../models/Quiz.js";
import mongoose from "mongoose";
import { ok, err } from "../helpers/envelope.js";

// Mock all models
jest.mock("../../models/Report.js", () => {
    const mockReport = jest.fn().mockImplementation(() => ({
        save: jest.fn().mockResolvedValue({})
    }));
    mockReport.find = jest.fn().mockReturnValue({
        lean: jest.fn().mockResolvedValue([])
    });
    mockReport.findById = jest.fn();
    mockReport.findOne = jest.fn();
    return {
        __esModule: true,
        default: mockReport
    };
});

jest.mock("../../models/User.js", () => ({
    __esModule: true,
    default: {
        findById: jest.fn(),
        findOne: jest.fn()
    }
}));

jest.mock("../../models/XPLog.js", () => ({
    __esModule: true,
    default: jest.fn().mockImplementation(() => ({
        save: jest.fn().mockResolvedValue({})
    }))
}));

jest.mock("../../models/Quiz.js", () => ({
    __esModule: true,
    default: {
        findOne: jest.fn()
    }
}));

// Mock the review scheduler service
jest.mock("../../services/reviewScheduler.js", () => ({
    createInitialReviewSchedules: jest.fn().mockResolvedValue(true)
}));

// Mock the logger
jest.mock("../../utils/logger.js", () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
}));

describe("Report Controller", () => {
  let req, res;

  beforeEach(() => {
    req = {
      body: {},
      user: { id: "userId" },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
      // getReportsUser sets cache-control headers before responding. Without
      // res.set the call threw, and the controller's catch turned it into a
      // generic 500 that looked like a query failure.
      set: jest.fn().mockReturnThis(),
    };
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("createReport", () => {
    it("should create a new report successfully", async () => {
        req.body = {
            username: "testuser",
            quizName: "Test Quiz",
            score: 10,
            total: 10,
            questions: [
                {
                    questionText: "What is 2+2?",
                    options: ["2", "3", "4", "5"],
                    userAnswer: "C",
                    userAnswerText: "4",
                    correctAnswer: "C",
                    correctAnswerText: "4",
                    answerTime: 5,
                }
            ],
        };

        const mockUser = {
            _id: "userId",
            name: "testuser",
            xp: 100,
            totalXP: 1000,
            level: 1,
            loginStreak: 0,
            quizStreak: 0,
            badges: [],
            unlockedThemes: [],
            selectedTheme: "Default",
            lastLogin: new Date(),
            lastQuizDate: new Date(),
            save: jest.fn().mockResolvedValue(true),
        };

        const mockQuiz = {
            _id: "quizId",
            title: "Test Quiz",
            questions: [
                {
                    _id: "q1",
                    questionText: "What is 2+2?",
                    options: ["2", "3", "4", "5"],
                    correctAnswer: "C"
                }
            ]
        };

        mongoose.Types.ObjectId.isValid = jest.fn().mockReturnValue(true);
        UserQuiz.findById.mockResolvedValue(mockUser);
        Quiz.findOne.mockResolvedValue(mockQuiz);
        Report.prototype.save = jest.fn().mockResolvedValue({});
        XPLog.prototype.save = jest.fn().mockResolvedValue({});

        await createReport(req, res);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith(ok(expect.any(Object)));
    });

    it("should handle missing required fields", async () => {
        req.body = {
            username: "testuser",
            // Missing quizName, score, total, questions
        };

        await createReport(req, res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            status: "error",
            message: "Validation failed",
            errors: expect.objectContaining({
                quizName: "Quiz name is required",
                questions: "Questions are required"
            })
        }));
    });

    it("should handle user not found", async () => {
        req.body = {
            username: "nonexistent",
            quizName: "Test Quiz",
            score: 10,
            total: 10,
            questions: [
                {
                    questionText: "What is 2+2?",
                    options: ["2", "3", "4", "5"],
                    userAnswer: "C",
                    userAnswerText: "4",
                    correctAnswer: "C",
                    correctAnswerText: "4",
                    answerTime: 5,
                }
            ],
        };

        mongoose.Types.ObjectId.isValid = jest.fn().mockReturnValue(false);
        UserQuiz.findById.mockResolvedValue(null);
        UserQuiz.findOne.mockResolvedValue(null);

        await createReport(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith(err("User not found"));
    });

    it("should handle database errors", async () => {
        req.body = {
            username: "testuser",
            quizName: "Test Quiz",
            score: 10,
            total: 10,
            questions: [
                {
                    questionText: "What is 2+2?",
                    options: ["2", "3", "4", "5"],
                    userAnswer: "C",
                    userAnswerText: "4",
                    correctAnswer: "C",
                    correctAnswerText: "4",
                    answerTime: 5,
                }
            ],
        };

        // Mock user lookup to return a user
        UserQuiz.findById.mockResolvedValue({
            _id: "userId",
            name: "testuser",
            totalXP: 100,
            badges: []
        });

        // Mock Quiz.findOne to return a quiz
        Quiz.findOne.mockResolvedValue({
            _id: "quizId",
            title: "Test Quiz",
            questions: []
        });

        mongoose.Types.ObjectId.isValid = jest.fn().mockReturnValue(true);
        // Mock the Report save method to throw an error
        Report.prototype.save = jest.fn().mockRejectedValue(new Error("Database error"));

        await expect(createReport(req, res)).rejects.toThrow();
      // The controller throws; error middleware renders it. Asserting the
      // throw keeps this meaningful instead of asserting a body that is
      // never written.
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("getReports", () => {
    it("should return all reports successfully", async () => {
      const mockReports = [
        { _id: "1", username: "user1", quizName: "Quiz 1" },
        { _id: "2", username: "user2", quizName: "Quiz 2" }
      ];
      Report.find.mockResolvedValue(mockReports);

      await getReports(req, res);

      expect(res.json).toHaveBeenCalledWith(ok(mockReports));
    });

    it("should handle database errors", async () => {
      Report.find.mockRejectedValue(new Error("Database error"));

      await expect(getReports(req, res)).rejects.toThrow();
      // The controller throws; error middleware renders it. Asserting the
      // throw keeps this meaningful instead of asserting a body that is
      // never written.
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("getReportsUser", () => {
    it("lets an admin read any user's reports by name", async () => {
      req.user = { id: "userId", role: "admin" };
      req.query = { username: "testuser" };
      const mockReports = [
        { _id: "1", username: "testuser", quizName: "Quiz 1" },
        { _id: "2", username: "testuser", quizName: "Quiz 2" }
      ];
      Report.find.mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockReports)
      });

      await getReportsUser(req, res);

      expect(Report.find).toHaveBeenCalledWith({ username: "testuser" });
      expect(res.json).toHaveBeenCalledWith(ok(mockReports));
    });

    it("lets an admin read every report", async () => {
      req.user = { id: "userId", role: "admin" };
      req.query = {};
      const mockReports = [
        { _id: "1", username: "user1", quizName: "Quiz 1" },
        { _id: "2", username: "user2", quizName: "Quiz 2" }
      ];
      Report.find.mockReturnValue({
        lean: jest.fn().mockResolvedValue(mockReports)
      });

      await getReportsUser(req, res);

      expect(Report.find).toHaveBeenCalledWith({});
      expect(res.json).toHaveBeenCalledWith(ok(mockReports));
    });

    it("gives a member only their own reports, whatever name they ask for", async () => {
      req.user = { id: "507f1f77bcf86cd799439011", role: "user" };
      req.query = { username: "someone-else" };
      UserQuiz.findById.mockReturnValue({
        select: jest.fn().mockReturnValue({ lean: jest.fn().mockResolvedValue({ name: "me" }) }),
      });
      Report.find.mockReturnValue({ lean: jest.fn().mockResolvedValue([]) });

      await getReportsUser(req, res);

      expect(Report.find).toHaveBeenCalledWith({
        $or: [{ userId: "507f1f77bcf86cd799439011" }, { userId: null, username: "me" }],
      });
    });

    it("should handle database errors", async () => {
      req.user = { id: "userId", role: "admin" };
      req.query = { username: "testuser" };
      Report.find.mockReturnValue({
        lean: jest.fn().mockRejectedValue(new Error("Database error"))
      });

      await expect(getReportsUser(req, res)).rejects.toThrow("Failed to retrieve reports");
      // The controller throws; error middleware renders it. Asserting the
      // throw keeps this meaningful instead of asserting a body that is
      // never written.
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("getReportsUserID", () => {
    it("returns the caller's own report", async () => {
      req.params = { id: "reportId123" };
      const mockReport = {
        _id: "reportId123",
        userId: "userId",
        username: "testuser",
        quizName: "Test Quiz",
        score: 10,
        total: 10
      };
      Report.findById.mockResolvedValue(mockReport);

      await getReportsUserID(req, res);

      expect(Report.findById).toHaveBeenCalledWith("reportId123");
      expect(res.json).toHaveBeenCalledWith(ok(mockReport));
    });

    it("hides another user's report as not found", async () => {
      req.params = { id: "reportId123" };
      Report.findById.mockResolvedValue({ _id: "reportId123", userId: "someone-else", username: "x" });

      await getReportsUserID(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it("should handle report not found", async () => {
      req.params = { id: "nonexistent" };
      Report.findById.mockResolvedValue(null);

      await getReportsUserID(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(err("Report not found"));
    });

    it("should handle database errors", async () => {
      req.params = { id: "reportId123" };
      Report.findById.mockRejectedValue(new Error("Database error"));

      await expect(getReportsUserID(req, res)).rejects.toThrow("Failed to retrieve report");
      // The controller throws; error middleware renders it. Asserting the
      // throw keeps this meaningful instead of asserting a body that is
      // never written.
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe("gradeAgainstQuiz", () => {
    const quiz = {
      totalMarks: 10,
      questions: [
        { question: "2+2", correctAnswer: "C", options: ["1", "2", "4", "5"] },
        { question: "3+3", correctAnswer: "A", options: ["6", "7", "8", "9"] },
      ],
    };

    it("scores from the stored answers with the quiz page's formula", () => {
      expect(gradeAgainstQuiz(quiz, [{ questionText: "2+2", userAnswer: "C" }, { questionText: "3+3", userAnswer: "A" }]).score).toBe(10);
      expect(gradeAgainstQuiz(quiz, [{ questionText: "2+2", userAnswer: "C" }, { questionText: "3+3", userAnswer: "B" }]).score).toBe(5);
    });

    it("counts a repeated question once", () => {
      const repeated = Array.from({ length: 5 }, () => ({ questionText: "2+2", userAnswer: "C" }));
      expect(gradeAgainstQuiz(quiz, repeated).score).toBe(5);
    });

    it("ignores the answer key the browser sends", () => {
      const result = gradeAgainstQuiz(quiz, [{ questionText: " 2+2 ", userAnswer: "A", correctAnswer: "A", correctAnswerText: "1" }]);
      expect(result.score).toBe(0);
      expect(result.questions[0]).toMatchObject({ correctAnswer: "C", correctAnswerText: "4" });
    });

    it("returns null when there is nothing to grade against", () => {
      expect(gradeAgainstQuiz(null, [])).toBeNull();
      expect(gradeAgainstQuiz({ questions: [] }, [])).toBeNull();
    });
  });

  describe("createReport ownership", () => {
    const member = () => ({
      _id: "userId", name: "Real Name", xp: 0, totalXP: 0, level: 1, badges: [],
      unlockedThemes: [], lastQuizDate: null, save: jest.fn().mockResolvedValue(true),
    });

    beforeEach(() => {
      mongoose.Types.ObjectId.isValid = jest.fn().mockReturnValue(true);
      req.user = { id: "userId" };
      Report.prototype.save = jest.fn().mockResolvedValue({});
      XPLog.prototype.save = jest.fn().mockResolvedValue({});
    });

    it("files the report under the signed-in user and clamps a score it can't check", async () => {
      UserQuiz.findById.mockResolvedValue(member());
      req.body = {
        username: "someone-else", quizName: "Q", score: 999, total: 10,
        questions: [{ questionText: "2+2", options: ["1", "2", "4", "5"], userAnswer: "C", userAnswerText: "4", correctAnswer: "C", correctAnswerText: "4", answerTime: 5 }],
      };

      await createReport(req, res);

      expect(Report).toHaveBeenCalledWith(expect.objectContaining({ username: "Real Name", userId: "userId", score: 10, total: 10 }));
    });

    it("replaces the submitted score with the server's grade when the quiz is known", async () => {
      UserQuiz.findById.mockResolvedValue(member());
      Quiz.findById = jest.fn().mockReturnValue({
        select: jest.fn().mockReturnValue({
          lean: jest.fn().mockResolvedValue({
            totalMarks: 4,
            questions: [{ question: "2+2", correctAnswer: "C", options: ["1", "2", "4", "5"] }, { question: "3+3", correctAnswer: "A", options: ["6", "7", "8", "9"] }],
          }),
        }),
      });
      req.body = {
        quizName: "Q", quizId: "507f1f77bcf86cd799439012", score: 4, total: 4,
        questions: [
          { questionText: "2+2", options: ["1", "2", "4", "5"], userAnswer: "C", userAnswerText: "4", correctAnswer: "C", correctAnswerText: "4", answerTime: 5 },
          { questionText: "3+3", options: ["6", "7", "8", "9"], userAnswer: "B", userAnswerText: "7", correctAnswer: "B", correctAnswerText: "7", answerTime: 5 },
        ],
      };

      await createReport(req, res);

      expect(Report).toHaveBeenCalledWith(expect.objectContaining({ score: 2, total: 4 }));
    });
  });
});
