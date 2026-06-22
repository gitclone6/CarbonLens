import { initializeApp } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-app.js";
import { getAnalytics, isSupported } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-analytics.js";
import {
    createUserWithEmailAndPassword,
    getAuth,
    GoogleAuthProvider,
    onAuthStateChanged as watchAuthState,
    signInWithEmailAndPassword,
    signInWithPopup,
    signOut,
    updateProfile
} from "https://www.gstatic.com/firebasejs/12.15.0/firebase-auth.js";
import { getDatabase, ref, push, set, get, update, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.15.0/firebase-database.js";

const firebaseConfig = {
    apiKey: "AIzaSyDdGdkZeNVzW83SyMh5N_QAGKjJ2oulYCA",
    authDomain: "carbonlens3-1b4d1.firebaseapp.com",
    databaseURL: "https://carbonlens3-1b4d1-default-rtdb.firebaseio.com",
    projectId: "carbonlens3-1b4d1",
    storageBucket: "carbonlens3-1b4d1.firebasestorage.app",
    messagingSenderId: "341540244539",
    appId: "1:341540244539:web:379ae1814435c7e3b6a01e",
    measurementId: "G-9QQ2JEVWZG"
};

const GEMINI_API_KEY = "AIzaSyBGjaQWKATB636-5SxxDQ1k6M7wKkWeUBw";
const GEMINI_MODEL = "gemini-3-flash-preview";
const GEMINI_PROMPT_FILE = "gemini-code-1781935529833.txt";
const GEMINI_DOCUMENT_PROMPT_FILE = "documentprompt.txt";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
const GEMINI_QUESTIONNAIRE_SCHEMA = {
    type: "object",
    properties: {
        questionnaire: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    question_id: { type: "string" },
                    target_scope: { type: "string" },
                    question_text: { type: "string" },
                    rationale: { type: "string" },
                    recommended_ui_input: {
                        type: "string",
                        enum: ["radio", "multi_select", "text_input", "yes_no"]
                    },
                    options: {
                        type: "array",
                        items: { type: "string" }
                    }
                },
                required: [
                    "question_id",
                    "target_scope",
                    "question_text",
                    "rationale",
                    "recommended_ui_input"
                ]
            }
        }
    },
    required: ["questionnaire"]
};
const GEMINI_DOCUMENT_REQUEST_SCHEMA = {
    type: "object",
    properties: {
        document_manifest: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    document_id: { type: "string" },
                    ghg_scope_category: { type: "string" },
                    document_title: { type: "string" },
                    user_instructions: { type: "string" },
                    data_points_to_extract: {
                        type: "array",
                        items: { type: "string" }
                    },
                    priority_level: {
                        type: "string",
                        enum: ["Mandatory", "High", "Optional Fallback"]
                    },
                    acceptable_file_types: {
                        type: "array",
                        items: { type: "string" }
                    }
                },
                required: [
                    "document_id",
                    "ghg_scope_category",
                    "document_title",
                    "user_instructions",
                    "data_points_to_extract",
                    "priority_level",
                    "acceptable_file_types"
                ]
            }
        }
    },
    required: ["document_manifest"]
};
const FLOOR_MAP_DOCUMENT = {
    document_id: "floor_maps",
    title: "Floor maps / facility layout plans",
    description: "Upload floor maps or layout plans for owned and leased buildings, including office, production, warehouse, and shared spaces where available.",
    reason: "Floor maps help CarbonLens verify facility boundaries, floor area allocation, occupancy zones, and shared-space assumptions for Scope 1, Scope 2, and lease-related Scope 3 calculations.",
    accepted_file_types: ["pdf", "png", "jpg", "jpeg", "dwg", "dxf"]
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const database = getDatabase(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

isSupported()
    .then((supported) => {
        if (supported) {
            getAnalytics(app);
        }
    })
    .catch((error) => {
        console.warn("Firebase Analytics could not start:", error);
    });

function requireAuthenticatedUser() {
    if (!auth.currentUser) {
        throw new Error("Sign in required before using the CarbonLens workspace.");
    }
    return auth.currentUser;
}

function accountRoot(uid) {
    return `accounts/${uid}`;
}

function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
}

function getSubmissionTime(submission) {
    if (typeof submission?.submittedAt === "number") {
        return submission.submittedAt;
    }
    if (typeof submission?.updatedAt === "number") {
        return submission.updatedAt;
    }
    const submittedAtClient = Date.parse(submission?.submittedAtClient || "");
    if (!Number.isNaN(submittedAtClient)) {
        return submittedAtClient;
    }
    const savedAt = Date.parse(submission?.savedAt || "");
    return Number.isNaN(savedAt) ? 0 : savedAt;
}

function collectSubmissionSnapshot(snapshot, databasePath, predicate = () => true) {
    if (!snapshot.exists()) return [];
    const value = snapshot.val() || {};
    return Object.entries(value)
        .filter(([, submission]) => submission && typeof submission === "object" && predicate(submission))
        .map(([submissionId, submission]) => ({
            ...submission,
            id: submissionId,
            submissionId,
            databasePath: `${databasePath}/${submissionId}`,
            sortTime: getSubmissionTime(submission)
        }));
}

function getLatestSubmission(submissions) {
    return submissions
        .filter(submission => submission?.onboardingData)
        .sort((a, b) => (b.sortTime || 0) - (a.sortTime || 0))[0] || null;
}

function cleanProfilePayload(user, extra = {}) {
    const payload = {
        accountId: user.uid,
        email: user.email || "",
        displayName: extra.displayName || user.displayName || "",
        photoURL: user.photoURL || "",
        providerId: extra.providerId || user.providerData?.[0]?.providerId || "password",
        lastActiveAt: serverTimestamp()
    };

    Object.keys(payload).forEach((key) => {
        if (payload[key] === undefined) {
            delete payload[key];
        }
    });

    return payload;
}

async function upsertAccountProfile(user, extra = {}) {
    await update(ref(database, `${accountRoot(user.uid)}/profile`), {
        ...cleanProfilePayload(user, extra),
        updatedAt: serverTimestamp()
    });
}

window.CarbonLensFirebase = {
    onAuthStateChanged(callback) {
        return watchAuthState(auth, async (user) => {
            if (user) {
                try {
                    await upsertAccountProfile(user);
                } catch (error) {
                    console.warn("Firebase account profile update failed:", error);
                }
            }
            callback(user);
        });
    },

    getCurrentAccountId() {
        return auth.currentUser?.uid || null;
    },

    async registerWithEmail({ email, password, displayName }) {
        const result = await createUserWithEmailAndPassword(auth, email, password);
        const cleanName = displayName?.trim();
        if (cleanName) {
            await updateProfile(result.user, { displayName: cleanName });
        }
        await upsertAccountProfile(result.user, {
            displayName: cleanName,
            providerId: "password"
        });
        return result.user;
    },

    async signInWithEmail(email, password) {
        const result = await signInWithEmailAndPassword(auth, email, password);
        await upsertAccountProfile(result.user, { providerId: "password" });
        return result.user;
    },

    async signInWithGoogle() {
        const result = await signInWithPopup(auth, googleProvider);
        await upsertAccountProfile(result.user, { providerId: "google.com" });
        return result.user;
    },

    async signOut() {
        await signOut(auth);
    },

    async saveOnboardingProgress(draftId, payload) {
        const user = requireAuthenticatedUser();
        const progressRef = ref(database, `${accountRoot(user.uid)}/companyOnboardingProgress/${draftId}`);
        await set(progressRef, {
            ...payload,
            accountId: user.uid,
            accountEmail: user.email || "",
            updatedAt: serverTimestamp()
        });
    },

    async loadOnboardingProgress(draftId) {
        const user = requireAuthenticatedUser();
        const progressSnapshot = await get(ref(database, `${accountRoot(user.uid)}/companyOnboardingProgress/${draftId}`));
        return progressSnapshot.exists() ? progressSnapshot.val() : null;
    },

    async submitOnboardingData(payload) {
        const user = requireAuthenticatedUser();
        const submissionRef = push(ref(database, `${accountRoot(user.uid)}/companyOnboardingSubmissions`));
        await set(submissionRef, {
            ...payload,
            accountId: user.uid,
            accountEmail: user.email || "",
            submittedAt: serverTimestamp()
        });
        return submissionRef.key;
    },

    async loadOnboardingSubmission(submissionId) {
        const user = requireAuthenticatedUser();
        const submissionSnapshot = await get(ref(database, `${accountRoot(user.uid)}/companyOnboardingSubmissions/${submissionId}`));
        if (submissionSnapshot.exists()) {
            return {
                ...submissionSnapshot.val(),
                id: submissionId,
                submissionId,
                databasePath: `${accountRoot(user.uid)}/companyOnboardingSubmissions/${submissionId}`
            };
        }

        const legacySnapshot = await get(ref(database, `companyOnboardingSubmissions/${submissionId}`));
        if (!legacySnapshot.exists()) return null;

        const legacySubmission = legacySnapshot.val();
        const userEmail = normalizeEmail(user.email);
        const isSameAccount = legacySubmission?.accountId === user.uid
            || normalizeEmail(legacySubmission?.accountEmail) === userEmail;

        return isSameAccount ? {
            ...legacySubmission,
            id: submissionId,
            submissionId,
            databasePath: `companyOnboardingSubmissions/${submissionId}`
        } : null;
    },

    async loadLatestOnboardingSubmission() {
        const user = requireAuthenticatedUser();
        const userEmail = normalizeEmail(user.email);
        const accountSubmissionsPath = `${accountRoot(user.uid)}/companyOnboardingSubmissions`;
        const legacySubmissionsPath = "companyOnboardingSubmissions";

        const [accountResult, legacyResult] = await Promise.allSettled([
            get(ref(database, accountSubmissionsPath)),
            get(ref(database, legacySubmissionsPath))
        ]);

        const submissions = [];
        if (accountResult.status === "fulfilled") {
            submissions.push(...collectSubmissionSnapshot(accountResult.value, accountSubmissionsPath));
        } else {
            console.warn("Account submission lookup failed:", accountResult.reason);
        }

        if (legacyResult.status === "fulfilled") {
            submissions.push(...collectSubmissionSnapshot(
                legacyResult.value,
                legacySubmissionsPath,
                submission => submission?.accountId === user.uid
                    || normalizeEmail(submission?.accountEmail) === userEmail
            ));
        } else {
            console.warn("Legacy submission lookup failed:", legacyResult.reason);
        }

        return getLatestSubmission(submissions);
    },

    async loadGeminiQuestionnaire(submissionId, questionnairePath = "") {
        const user = requireAuthenticatedUser();
        const candidatePaths = [
            questionnairePath,
            `${accountRoot(user.uid)}/geminiQuestionnaires/${submissionId}`,
            `geminiQuestionnaires/${submissionId}`
        ].filter(Boolean);

        for (const candidatePath of [...new Set(candidatePaths)]) {
            try {
                const questionnaireSnapshot = await get(ref(database, candidatePath));
                if (questionnaireSnapshot.exists()) {
                    return {
                        ...questionnaireSnapshot.val(),
                        databasePath: candidatePath
                    };
                }
            } catch (error) {
                console.warn(`Gemini questionnaire lookup failed at ${candidatePath}:`, error);
            }
        }

        return null;
    },

    async saveGeminiQuestionnaire(submissionId, payload, submissionPath = "") {
        const user = requireAuthenticatedUser();
        const questionnairePath = `${accountRoot(user.uid)}/geminiQuestionnaires/${submissionId}`;
        const targetSubmissionPath = submissionPath || `${accountRoot(user.uid)}/companyOnboardingSubmissions/${submissionId}`;
        const metadata = {
            ...(payload.metadata || {}),
            accountId: user.uid,
            accountEmail: user.email || "",
            submissionId,
            databasePath: questionnairePath,
            status: "questions_generated",
            updatedAt: serverTimestamp()
        };

        await set(ref(database, questionnairePath), {
            status: "questions_generated",
            questionCount: payload.questionOrder?.length || 0,
            metadata,
            triageSnapshot: payload.triageSnapshot || null,
            questionOrder: payload.questionOrder || [],
            questionsById: payload.questionsById || {}
        });

        await update(ref(database, targetSubmissionPath), {
            geminiQuestionnaire: {
                questionnaireId: submissionId,
                databasePath: questionnairePath,
                status: "questions_generated",
                questionCount: payload.questionOrder?.length || 0,
                generatedAtClient: payload.metadata?.generatedAtClient || "",
                updatedAt: serverTimestamp()
            }
        });

        return questionnairePath;
    },

    async saveGeminiQuestionnaireAnswers(submissionId, payload, submissionPath = "") {
        const user = requireAuthenticatedUser();
        const questionnairePath = `${accountRoot(user.uid)}/geminiQuestionnaires/${submissionId}`;
        const targetSubmissionPath = submissionPath || `${accountRoot(user.uid)}/companyOnboardingSubmissions/${submissionId}`;
        const answerStatus = payload.answeredCount >= payload.totalQuestions ? "answered" : "answers_partially_saved";

        await update(ref(database, questionnairePath), {
            answersByQuestionId: payload.answersByQuestionId || {},
            status: answerStatus,
            answeredCount: payload.answeredCount || 0,
            totalQuestions: payload.totalQuestions || 0,
            answeredAtClient: payload.answeredAtClient || "",
            "metadata/status": answerStatus,
            "metadata/answeredAtClient": payload.answeredAtClient || "",
            updatedAt: serverTimestamp()
        });

        await update(ref(database, targetSubmissionPath), {
            "geminiQuestionnaire/questionnaireId": submissionId,
            "geminiQuestionnaire/databasePath": questionnairePath,
            "geminiQuestionnaire/status": answerStatus,
            "geminiQuestionnaire/answeredCount": payload.answeredCount || 0,
            "geminiQuestionnaire/totalQuestions": payload.totalQuestions || 0,
            "geminiQuestionnaire/answeredAtClient": payload.answeredAtClient || "",
            "geminiQuestionnaire/updatedAt": serverTimestamp()
        });
    },

    async saveGeminiDocumentRequest(submissionId, payload, submissionPath = "") {
        const user = requireAuthenticatedUser();
        const questionnairePath = `${accountRoot(user.uid)}/geminiQuestionnaires/${submissionId}`;
        const targetSubmissionPath = submissionPath || `${accountRoot(user.uid)}/companyOnboardingSubmissions/${submissionId}`;
        const documentRequestPath = `${questionnairePath}/documentRequest`;
        const documentRequestPayload = {
            ...payload,
            accountId: user.uid,
            accountEmail: user.email || "",
            submissionId,
            databasePath: documentRequestPath,
            generatedAt: serverTimestamp()
        };

        await set(ref(database, documentRequestPath), documentRequestPayload);
        await update(ref(database, targetSubmissionPath), {
            "geminiQuestionnaire/documentRequest": {
                databasePath: documentRequestPath,
                summary: payload.document_request_summary || "",
                documentCount: payload.required_documents?.length || 0,
                generatedAtClient: payload.generatedAtClient || "",
                updatedAt: serverTimestamp()
            }
        });

        return documentRequestPath;
    },

    async markGeminiQuestionnaireFailed(submissionId, payload, submissionPath = "") {
        const user = requireAuthenticatedUser();
        const targetSubmissionPath = submissionPath || `${accountRoot(user.uid)}/companyOnboardingSubmissions/${submissionId}`;
        await update(ref(database, targetSubmissionPath), {
            geminiQuestionnaire: {
                questionnaireId: submissionId,
                status: "generation_failed",
                errorMessage: payload.errorMessage || "Gemini questionnaire generation failed.",
                failedAtClient: payload.failedAtClient || new Date().toISOString(),
                updatedAt: serverTimestamp()
            }
        });
    },

    async markOnboardingProgressComplete(draftId, submissionId) {
        const user = requireAuthenticatedUser();
        await update(ref(database, `${accountRoot(user.uid)}/companyOnboardingProgress/${draftId}`), {
            status: "submitted",
            submissionId,
            submittedAt: serverTimestamp()
        });
    }
};

/**
 * CarbonLens — Onboarding Wizard Controller
 * Interactive 8-step logic, conditional field handlers, dynamic tables, tag inputs and search autocomplete.
 */

document.addEventListener('DOMContentLoaded', () => {
    // ========================
    // State
    // ========================
    let currentStep = 1;
    const totalSteps = 8;
    const formData = {
        subsidiaries: []
    };

    // Static autocomplete dataset for industry classification codes
    const classCodes = [
        { code: "511210", label: "511210 - Software Publishers" },
        { code: "334111", label: "334111 - Electronic Computer Manufacturing" },
        { code: "443142", label: "443142 - Electronics Stores" },
        { code: "621111", label: "621111 - Offices of Physicians" },
        { code: "541511", label: "541511 - Custom Computer Programming Services" },
        { code: "325412", label: "325412 - Pharmaceutical Preparation Manufacturing" },
        { code: "452990", label: "452990 - All Other General Merchandise Stores" },
        { code: "611310", label: "611310 - Colleges, Universities, and Professional Schools" },
        { code: "522110", label: "522110 - Commercial Banking" }
    ];

    // ========================
    // DOM References
    // ========================
    const btnNext = document.getElementById('btn-next');
    const btnBack = document.getElementById('btn-back');
    const stepDots = document.querySelectorAll('.dot');
    const progressSteps = document.querySelectorAll('.progress-step');
    const formSteps = document.querySelectorAll('.form-step');
    const successOverlay = document.getElementById('success-overlay');
    const successContent = document.getElementById('success-content');
    const successIcon = document.getElementById('success-icon');
    const successTitle = document.getElementById('success-title');
    const successMessage = document.getElementById('success-message');
    const btnCloseSuccess = document.getElementById('btn-close-success');
    const aiQuestionnaireForm = document.getElementById('ai-questionnaire-form');
    const aiQuestionnaireStatus = document.getElementById('ai-questionnaire-status');
    const aiQuestionnaireSummary = document.getElementById('ai-questionnaire-summary');
    const aiQuestionList = document.getElementById('ai-question-list');
    const btnSaveAiAnswers = document.getElementById('btn-save-ai-answers');
    const btnSaveProgress = document.getElementById('btn-save-progress');
    const saveStatus = document.getElementById('save-status');
    const formPanelEl = document.getElementById('form-panel');
    const authScreen = document.getElementById('auth-screen');
    const appShell = document.getElementById('app-shell');
    const authForm = document.getElementById('auth-form');
    const authName = document.getElementById('auth-name');
    const authEmail = document.getElementById('auth-email');
    const authPassword = document.getElementById('auth-password');
    const authConfirmPassword = document.getElementById('auth-confirm-password');
    const authNameField = document.getElementById('auth-name-field');
    const authConfirmField = document.getElementById('auth-confirm-field');
    const authSubmit = document.getElementById('auth-submit');
    const authGoogle = document.getElementById('auth-google');
    const authMessage = document.getElementById('auth-message');
    const authModeTitle = document.getElementById('auth-mode-title');
    const authModeCopy = document.getElementById('auth-mode-copy');
    const authTabs = document.querySelectorAll('.auth-tab');
    const authPasswordToggle = document.querySelector('.password-toggle');
    const authRememberRow = document.getElementById('remember-row');
    const authForgotLink = document.getElementById('forgot-link');
    const navLogin = document.getElementById('nav-login');
    const navSignup = document.getElementById('nav-signup');
    const navUser = document.getElementById('nav-user');
    const navLogout = document.getElementById('nav-logout');

    const pagePaths = window.CarbonLensPagePaths || {};
    const LOGIN_PAGE = pagePaths.login || 'login.html';
    const ASSESSMENT_PAGE = pagePaths.assessment || 'assessment.html';
    const DRAFT_ID_KEY = 'carbonlens:onboardingDraftId';
    const LOCAL_PROGRESS_KEY = 'carbonlens:onboardingProgress';
    const AUTOSAVE_DELAY_MS = 900;
    const saveButtonDefaultHTML = btnSaveProgress?.innerHTML || '';
    let activeAccountId = null;
    let authMode = 'login';
    let draftId = null;
    let autosaveTimer = null;
    let autosaveReady = false;
    let isRestoringProgress = false;
    let activeGeminiSubmissionId = null;
    let activeGeminiSubmissionPath = null;
    let activeGeminiQuestionnaire = null;
    let restoredSubmittedSubmissionId = null;
    let restoredSubmittedSubmission = null;
    let shouldNavigateToDashboard = false;

    function createDraftId() {
        if (window.crypto?.randomUUID) {
            return window.crypto.randomUUID();
        }
        return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }

    function getStorageItem(key) {
        try {
            return window.localStorage.getItem(key);
        } catch (error) {
            console.warn('Unable to read local progress:', error);
            return null;
        }
    }

    function setStorageItem(key, value) {
        try {
            window.localStorage.setItem(key, value);
            return true;
        } catch (error) {
            console.warn('Unable to save local progress:', error);
            return false;
        }
    }

    function removeStorageItem(key) {
        try {
            window.localStorage.removeItem(key);
        } catch (error) {
            console.warn('Unable to clear local progress:', error);
        }
    }

    function getAccountStorageSuffix() {
        return activeAccountId || 'signed-out';
    }

    function getDraftIdStorageKey() {
        return `${DRAFT_ID_KEY}:${getAccountStorageSuffix()}`;
    }

    function getLocalProgressStorageKey() {
        return `${LOCAL_PROGRESS_KEY}:${getAccountStorageSuffix()}`;
    }

    function getOrCreateDraftId() {
        const storageKey = getDraftIdStorageKey();
        const existingDraftId = getStorageItem(storageKey);
        if (existingDraftId) {
            return existingDraftId;
        }
        const nextDraftId = createDraftId();
        setStorageItem(storageKey, nextDraftId);
        return nextDraftId;
    }

    function setSaveStatus(message, state = 'idle') {
        if (!saveStatus) return;
        saveStatus.textContent = message;
        saveStatus.dataset.state = state;
    }

    function getFirebaseBridge() {
        return window.CarbonLensFirebase || null;
    }

    function navigateToPage(page, hash = '') {
        const nextUrl = `${page}${hash}`;
        const currentPage = window.location.pathname.split('/').pop() || 'index.html';
        if (currentPage === page && window.location.hash === hash) {
            return;
        }
        window.location.assign(nextUrl);
    }

    function getButtonArrowSvg() {
        return '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>';
    }

    function sanitizeFirebaseKey(value, fallback = 'question') {
        const cleaned = String(value || fallback)
            .trim()
            .replace(/[.#$\[\]\/]/g, '_')
            .replace(/\s+/g, '_')
            .replace(/_+/g, '_')
            .slice(0, 90);
        return cleaned || fallback;
    }

    function setCloseButton(label = 'Back to Dashboard', hidden = false) {
        if (!btnCloseSuccess) return;
        btnCloseSuccess.hidden = hidden;
        btnCloseSuccess.innerHTML = `${label} ${getButtonArrowSvg()}`;
    }

    function setQuestionnaireStatus(message = '', state = 'idle') {
        if (!aiQuestionnaireStatus) return;
        aiQuestionnaireStatus.textContent = message;
        aiQuestionnaireStatus.dataset.state = state;
        aiQuestionnaireStatus.hidden = !message;
    }

    function resetGeminiQuestionnaireUi() {
        activeGeminiSubmissionId = null;
        activeGeminiSubmissionPath = null;
        activeGeminiQuestionnaire = null;
        shouldNavigateToDashboard = false;
        successContent?.classList.remove('ai-questionnaire-ready', 'ai-questionnaire-loading');
        if (aiQuestionnaireForm) aiQuestionnaireForm.hidden = true;
        if (aiQuestionList) aiQuestionList.innerHTML = '';
        if (aiQuestionnaireSummary) aiQuestionnaireSummary.textContent = '';
        setQuestionnaireStatus('');
        setCloseButton('Back to Dashboard', false);
    }

    function showGeminiLoadingState() {
        resetGeminiQuestionnaireUi();
        shouldNavigateToDashboard = false;
        successContent?.classList.add('ai-questionnaire-loading');
        if (successTitle) successTitle.textContent = 'Onboarding Saved';
        if (successMessage) {
            successMessage.textContent = 'Your triage details are in Firebase. Gemini is generating the follow-up boundary questionnaire from the saved company profile.';
        }
        setQuestionnaireStatus('Calling Gemini and building your tailored questions...', 'saving');
        setCloseButton('Back to Dashboard', true);
        successOverlay?.classList.add('visible');
    }

    function showGeminiFailureState(error) {
        shouldNavigateToDashboard = false;
        successContent?.classList.remove('ai-questionnaire-loading');
        if (successTitle) successTitle.textContent = 'Onboarding Saved';
        if (successMessage) {
            successMessage.textContent = 'Your triage details were saved to Firebase, but the Gemini questionnaire could not be generated. Check the API key, model access, and browser console details.';
        }
        if (aiQuestionnaireForm) aiQuestionnaireForm.hidden = true;
        setQuestionnaireStatus(error?.message || 'Gemini questionnaire generation failed.', 'error');
        setCloseButton('Back to Dashboard', false);
    }

    async function loadGeminiPromptTemplate() {
        const response = await fetch(GEMINI_PROMPT_FILE, { cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`Prompt file could not be loaded: ${GEMINI_PROMPT_FILE}`);
        }
        return response.text();
    }

    function buildGeminiPrompt(promptTemplate, firebaseSubmission, submissionId) {
        const firebasePath = firebaseSubmission?.databasePath || `accounts/${activeAccountId}/companyOnboardingSubmissions/${submissionId}`;
        const triagePayload = {
            firebasePath,
            submissionId,
            draftId: firebaseSubmission?.draftId || draftId,
            status: firebaseSubmission?.status || 'submitted',
            submittedAtClient: firebaseSubmission?.submittedAtClient || '',
            onboardingData: firebaseSubmission?.onboardingData || {}
        };
        const triageJson = JSON.stringify(triagePayload, null, 2);
        const placeholder = '[INSERT_YOUR_JSON_OR_TEXT_OF_THE_TRIAGE_ANSWERS_HERE]';

        if (promptTemplate.includes(placeholder)) {
            return promptTemplate.replace(placeholder, triageJson);
        }

        return `${promptTemplate.trim()}\n\nINPUT TRIAGE DATA FOR THE ORGANIZATION:\n${triageJson}`;
    }

    function extractGeminiText(responsePayload) {
        const parts = responsePayload?.candidates?.[0]?.content?.parts || [];
        return parts
            .map(part => part?.text || '')
            .filter(Boolean)
            .join('\n')
            .trim();
    }

    function parseGeminiJson(rawText) {
        const cleaned = String(rawText || '')
            .trim()
            .replace(/^```(?:json)?\s*/i, '')
            .replace(/\s*```$/i, '')
            .trim();

        try {
            return JSON.parse(cleaned);
        } catch (error) {
            const objectStart = cleaned.indexOf('{');
            const objectEnd = cleaned.lastIndexOf('}');
            if (objectStart !== -1 && objectEnd > objectStart) {
                return JSON.parse(cleaned.slice(objectStart, objectEnd + 1));
            }

            const arrayStart = cleaned.indexOf('[');
            const arrayEnd = cleaned.lastIndexOf(']');
            if (arrayStart !== -1 && arrayEnd > arrayStart) {
                return JSON.parse(cleaned.slice(arrayStart, arrayEnd + 1));
            }

            throw error;
        }
    }

    function normalizeGeminiQuestionnaire(parsedJson) {
        const sourceQuestions = Array.isArray(parsedJson)
            ? parsedJson
            : parsedJson?.questionnaire;

        if (!Array.isArray(sourceQuestions) || sourceQuestions.length === 0) {
            throw new Error('Gemini returned JSON, but it did not include a questionnaire array.');
        }

        const usedKeys = new Set();
        return sourceQuestions.map((question, index) => {
            const order = index + 1;
            const questionId = String(question?.question_id || `question_${String(order).padStart(2, '0')}`);
            const recommendedInput = String(question?.recommended_ui_input || 'text_input');
            const recommendedUiInput = ['radio', 'multi_select', 'text_input', 'yes_no'].includes(recommendedInput)
                ? recommendedInput
                : 'text_input';
            let storageKey = sanitizeFirebaseKey(questionId, `question_${order}`);
            if (usedKeys.has(storageKey)) {
                storageKey = `${storageKey}_${order}`;
            }
            usedKeys.add(storageKey);

            return {
                storageKey,
                order,
                questionId,
                targetScope: String(question?.target_scope || 'Boundary Definition'),
                questionText: String(question?.question_text || ''),
                rationale: String(question?.rationale || ''),
                recommendedUiInput,
                options: Array.isArray(question?.options)
                    ? question.options.map(option => String(option)).filter(Boolean)
                    : null
            };
        });
    }

    async function requestGeminiQuestionnaire(firebaseSubmission, submissionId) {
        const promptTemplate = await loadGeminiPromptTemplate();
        const prompt = buildGeminiPrompt(promptTemplate, firebaseSubmission, submissionId);
        const response = await fetch(GEMINI_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': GEMINI_API_KEY
            },
            body: JSON.stringify({
                contents: [
                    {
                        role: 'user',
                        parts: [{ text: prompt }]
                    }
                ],
                generationConfig: {
                    responseMimeType: 'application/json',
                    responseJsonSchema: GEMINI_QUESTIONNAIRE_SCHEMA
                }
            })
        });
        const responsePayload = await response.json().catch(() => null);

        if (!response.ok) {
            const apiMessage = responsePayload?.error?.message || response.statusText || 'Gemini API request failed.';
            throw new Error(`Gemini API ${response.status}: ${apiMessage}`);
        }

        const rawText = extractGeminiText(responsePayload);
        if (!rawText) {
            throw new Error('Gemini returned no questionnaire text.');
        }

        const parsedJson = parseGeminiJson(rawText);
        return {
            rawText,
            parsedJson,
            questions: normalizeGeminiQuestionnaire(parsedJson),
            promptCharacterCount: prompt.length
        };
    }

    function getActiveSubmissionSnapshot() {
        return restoredSubmittedSubmission || {
            id: activeGeminiSubmissionId,
            submissionId: activeGeminiSubmissionId,
            databasePath: activeGeminiSubmissionPath,
            onboardingData: collectFormOnboardingData()
        };
    }

    async function loadGeminiDocumentPromptTemplate() {
        const response = await fetch(GEMINI_DOCUMENT_PROMPT_FILE, { cache: 'no-store' });
        if (!response.ok) {
            throw new Error(`Document prompt file could not be loaded: ${GEMINI_DOCUMENT_PROMPT_FILE}`);
        }
        return response.text();
    }

    async function buildGeminiDocumentPrompt({ firebaseSubmission, answerPayload }) {
        const boundaryProfile = {
            sourceSubmissionPath: firebaseSubmission?.databasePath || activeGeminiSubmissionPath || "",
            submissionId: firebaseSubmission?.submissionId || firebaseSubmission?.id || activeGeminiSubmissionId || "",
            onboardingData: firebaseSubmission?.onboardingData || {},
            geminiQuestions: activeGeminiQuestionnaire?.questions || [],
            geminiAnswers: answerPayload?.answersByQuestionId || {}
        };

        const promptTemplate = await loadGeminiDocumentPromptTemplate();
        const boundaryJson = JSON.stringify(boundaryProfile, null, 2);
        const placeholder = '[INSERT_COMBINED_JSON_OF_TRIAGE_DATA_AND_QUESTIONNAIRE_ANSWERS_HERE]';

        if (promptTemplate.includes(placeholder)) {
            return promptTemplate.replace(placeholder, boundaryJson);
        }

        return `${promptTemplate.trim()}\n\nINPUT BOUNDARY DEFINITION PROFILE:\n${boundaryJson}`;
    }

    function normalizeDocumentRequest(rawRequest = {}) {
        // Support both new schema (document_manifest) and legacy schema (required_documents)
        const sourceDocuments = Array.isArray(rawRequest.document_manifest)
            ? rawRequest.document_manifest
            : Array.isArray(rawRequest.required_documents)
                ? rawRequest.required_documents
                : [];

        const normalizedDocuments = sourceDocuments
            .map((documentItem, index) => {
                // Map new document_manifest fields to internal format
                const title = String(
                    documentItem?.document_title || documentItem?.title || `Required document ${index + 1}`
                ).trim();
                const description = String(
                    documentItem?.user_instructions || documentItem?.description || ''
                ).trim();
                const reason = String(
                    documentItem?.ghg_scope_category || documentItem?.reason || ''
                ).trim();
                const fileTypes = Array.isArray(documentItem?.acceptable_file_types)
                    ? documentItem.acceptable_file_types
                    : Array.isArray(documentItem?.accepted_file_types)
                        ? documentItem.accepted_file_types
                        : ["pdf", "csv", "xlsx", "png", "jpg"];

                return {
                    document_id: sanitizeFirebaseKey(documentItem?.document_id || `document_${index + 1}`, `document_${index + 1}`),
                    title,
                    description,
                    reason,
                    accepted_file_types: fileTypes.map(type => String(type).replace(/^\./, '').toLowerCase()).filter(Boolean),
                    // Preserve new fields for Firebase storage
                    ghg_scope_category: String(documentItem?.ghg_scope_category || '').trim(),
                    data_points_to_extract: Array.isArray(documentItem?.data_points_to_extract)
                        ? documentItem.data_points_to_extract.map(p => String(p))
                        : [],
                    priority_level: String(documentItem?.priority_level || 'Mandatory').trim()
                };
            })
            .filter(documentItem => documentItem.title);

        const hasFloorMaps = normalizedDocuments.some(documentItem => {
            const id = documentItem.document_id.toLowerCase();
            const title = documentItem.title.toLowerCase();
            return id === "floor_maps" || title.includes("floor map") || title.includes("layout");
        });

        if (!hasFloorMaps) {
            normalizedDocuments.unshift(FLOOR_MAP_DOCUMENT);
        }

        // Build summary from first few document scope categories if not provided directly
        const summaryText = rawRequest.document_request_summary
            || "Upload the required documents CarbonAI identified from your assessment data.";

        return {
            document_request_summary: String(summaryText).trim(),
            required_documents: normalizedDocuments,
            generatedAtClient: new Date().toISOString(),
            source: "gemini-document-request"
        };
    }

    function buildFallbackDocumentRequest() {
        return normalizeDocumentRequest({
            document_request_summary: "CarbonAI could not complete the dynamic document checklist, so CarbonLens is requesting the core files needed to validate facility, energy, and activity data.",
            required_documents: [
                FLOOR_MAP_DOCUMENT,
                {
                    document_id: "utility_bills",
                    title: "Electricity and utility bills",
                    description: "Upload electricity, gas, steam, chilled water, and other utility bills for the reporting period.",
                    reason: "Utility bills validate purchased energy consumption and Scope 2 emissions inputs.",
                    accepted_file_types: ["pdf", "csv", "xlsx"]
                },
                {
                    document_id: "fuel_purchase_records",
                    title: "Fuel purchase records",
                    description: "Upload invoices, fuel-card exports, or logs for stationary fuel and company vehicle fuel purchases.",
                    reason: "Fuel records support Scope 1 combustion and fleet calculations where applicable.",
                    accepted_file_types: ["pdf", "csv", "xlsx"]
                },
                {
                    document_id: "lease_or_occupancy_records",
                    title: "Lease and occupancy records",
                    description: "Upload lease agreements or occupancy summaries for leased facilities and shared spaces.",
                    reason: "Lease records support boundary decisions and allocation of building emissions.",
                    accepted_file_types: ["pdf", "doc", "docx"]
                }
            ]
        });
    }

    async function requestGeminiDocumentRequest(answerPayload) {
        const firebaseSubmission = getActiveSubmissionSnapshot();
        const prompt = await buildGeminiDocumentPrompt({ firebaseSubmission, answerPayload });
        const response = await fetch(GEMINI_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': GEMINI_API_KEY
            },
            body: JSON.stringify({
                contents: [
                    {
                        role: 'user',
                        parts: [{ text: prompt }]
                    }
                ],
                generationConfig: {
                    responseMimeType: 'application/json',
                    responseJsonSchema: GEMINI_DOCUMENT_REQUEST_SCHEMA
                }
            })
        });
        const responsePayload = await response.json().catch(() => null);

        if (!response.ok) {
            const apiMessage = responsePayload?.error?.message || response.statusText || 'Gemini document request failed.';
            throw new Error(`Gemini API ${response.status}: ${apiMessage}`);
        }

        const rawText = extractGeminiText(responsePayload);
        if (!rawText) {
            throw new Error('Gemini returned no document request text.');
        }

        return normalizeDocumentRequest(parseGeminiJson(rawText));
    }

    function saveDocumentRequestForDashboard(documentRequest) {
        try {
            window.sessionStorage.setItem('carbonlens:documentRequest', JSON.stringify(documentRequest));
        } catch (error) {
            console.warn('Could not save document request for dashboard:', error);
        }
    }

    async function generateAndSaveDocumentRequest(answerPayload) {
        const firebaseBridge = getFirebaseBridge();
        let documentRequest;

        try {
            setQuestionnaireStatus('Generating required document checklist...', 'saving');
            documentRequest = await requestGeminiDocumentRequest(answerPayload);
        } catch (error) {
            console.error('Gemini document checklist generation failed:', error);
            documentRequest = buildFallbackDocumentRequest();
        }

        saveDocumentRequestForDashboard(documentRequest);

        if (firebaseBridge?.saveGeminiDocumentRequest && activeGeminiSubmissionId) {
            try {
                const documentRequestPath = await firebaseBridge.saveGeminiDocumentRequest(
                    activeGeminiSubmissionId,
                    documentRequest,
                    activeGeminiSubmissionPath
                );
                documentRequest.databasePath = documentRequestPath;
                saveDocumentRequestForDashboard(documentRequest);
            } catch (error) {
                console.warn('Document checklist could not be saved to Firebase:', error);
            }
        }

        return documentRequest;
    }

    function buildGeminiQuestionnairePayload({ submissionId, firebaseSubmission, geminiResult }) {
        const questionsById = {};
        const questionOrder = [];

        geminiResult.questions.forEach(question => {
            questionOrder.push(question.storageKey);
            questionsById[question.storageKey] = {
                order: question.order,
                questionId: question.questionId,
                targetScope: question.targetScope,
                questionText: question.questionText,
                rationale: question.rationale,
                recommendedUiInput: question.recommendedUiInput,
                options: question.options || null
            };
        });

        return {
            metadata: {
                draftId: firebaseSubmission?.draftId || draftId,
                model: GEMINI_MODEL,
                promptFile: GEMINI_PROMPT_FILE,
                sourceSubmissionPath: firebaseSubmission?.databasePath || `accounts/${activeAccountId}/companyOnboardingSubmissions/${submissionId}`,
                generatedAtClient: new Date().toISOString(),
                questionCount: questionOrder.length,
                promptCharacterCount: geminiResult.promptCharacterCount,
                rawResponseText: geminiResult.rawText
            },
            triageSnapshot: firebaseSubmission?.onboardingData || {},
            questionOrder,
            questionsById
        };
    }

    function createQuestionnaireChoice(question, fieldName, options) {
        const group = document.createElement('div');
        group.className = 'ai-input-options';
        const inputType = question.recommendedUiInput === 'multi_select' ? 'checkbox' : 'radio';

        options.forEach((option, optionIndex) => {
            const label = document.createElement('label');
            label.className = 'ai-choice';

            const input = document.createElement('input');
            input.type = inputType;
            input.name = fieldName;
            input.value = option;
            if (inputType === 'radio' && optionIndex === 0) {
                input.required = true;
            }

            const span = document.createElement('span');
            span.textContent = option;

            label.append(input, span);
            group.append(label);
        });

        return group;
    }

    function createQuestionnaireInput(question, index) {
        const fieldName = `gemini-question-${index}`;

        if (question.recommendedUiInput === 'yes_no') {
            return createQuestionnaireChoice(question, fieldName, ['Yes', 'No', 'Not sure']);
        }

        if (question.recommendedUiInput === 'radio' && question.options?.length) {
            return createQuestionnaireChoice(question, fieldName, question.options);
        }

        if (question.recommendedUiInput === 'multi_select' && question.options?.length) {
            return createQuestionnaireChoice(question, fieldName, question.options);
        }

        const textarea = document.createElement('textarea');
        textarea.name = fieldName;
        textarea.rows = 3;
        textarea.placeholder = 'Type the answer here';
        return textarea;
    }

    function normalizeStoredGeminiQuestionnaire(questionnaire) {
        const questionsById = questionnaire?.questionsById || {};
        const orderedKeys = Array.isArray(questionnaire?.questionOrder) && questionnaire.questionOrder.length > 0
            ? questionnaire.questionOrder
            : Object.keys(questionsById).sort((a, b) => {
                const orderA = Number(questionsById[a]?.order || 0);
                const orderB = Number(questionsById[b]?.order || 0);
                return orderA - orderB;
            });

        return orderedKeys
            .map((storageKey, index) => {
                const question = questionsById[storageKey];
                if (!question) return null;
                return {
                    storageKey,
                    order: Number(question.order || index + 1),
                    questionId: String(question.questionId || question.question_id || storageKey),
                    targetScope: String(question.targetScope || question.target_scope || 'Boundary Definition'),
                    questionText: String(question.questionText || question.question_text || ''),
                    rationale: String(question.rationale || ''),
                    recommendedUiInput: String(question.recommendedUiInput || question.recommended_ui_input || 'text_input'),
                    options: Array.isArray(question.options) ? question.options : null
                };
            })
            .filter(question => question?.questionText);
    }

    function applyGeminiAnswers(questions, answersByQuestionId = {}) {
        if (!aiQuestionnaireForm) return;

        questions.forEach((question, index) => {
            const savedAnswer = answersByQuestionId?.[question.storageKey]?.answer;
            if (savedAnswer === undefined || savedAnswer === null) return;

            const controls = Array.from(aiQuestionnaireForm.querySelectorAll(`[name="gemini-question-${index}"]`));
            if (Array.isArray(savedAnswer)) {
                const answerSet = new Set(savedAnswer.map(String));
                controls.forEach(control => {
                    control.checked = answerSet.has(control.value);
                });
                return;
            }

            const answerText = String(savedAnswer);
            const matchingChoice = controls.find(control => control.value === answerText);
            if (matchingChoice) {
                matchingChoice.checked = true;
            } else if (controls[0] && 'value' in controls[0]) {
                controls[0].value = answerText;
            }
        });
    }

    function renderGeminiQuestionnaire(submissionId, questions, questionnairePath, options = {}) {
        activeGeminiSubmissionId = submissionId;
        activeGeminiSubmissionPath = options.submissionPath || null;
        activeGeminiQuestionnaire = { questions, questionnairePath };
        successContent?.classList.remove('ai-questionnaire-loading');
        successContent?.classList.add('ai-questionnaire-ready');
        if (successTitle) successTitle.textContent = 'Gemini Follow-up Questions';
        if (successMessage) {
            successMessage.textContent = 'Answer these tailored boundary and data-readiness questions. The questions are already saved in Firebase, and your answers will be stored against the same submission.';
        }
        if (aiQuestionnaireSummary) {
            aiQuestionnaireSummary.textContent = `${questions.length} questions generated by ${GEMINI_MODEL}. Firebase node: ${questionnairePath}`;
        }
        if (aiQuestionList) {
            aiQuestionList.innerHTML = '';
            questions.forEach((question, index) => {
                const item = document.createElement('section');
                item.className = 'ai-question-item';
                item.dataset.questionKey = question.storageKey;

                const scope = document.createElement('span');
                scope.className = 'ai-question-scope';
                scope.textContent = question.targetScope;

                const title = document.createElement('h3');
                title.textContent = `${question.order}. ${question.questionText}`;

                const rationale = document.createElement('p');
                rationale.className = 'ai-question-rationale';
                rationale.textContent = question.rationale;

                item.append(scope, title, rationale, createQuestionnaireInput(question, index));
                aiQuestionList.append(item);
            });
        }
        if (aiQuestionnaireForm) aiQuestionnaireForm.hidden = false;
        if (options.answersByQuestionId) {
            applyGeminiAnswers(questions, options.answersByQuestionId);
        }
        if (btnSaveAiAnswers) {
            btnSaveAiAnswers.disabled = false;
            btnSaveAiAnswers.innerHTML = `Save AI Answers ${getButtonArrowSvg()}`;
        }
        const answeredCount = Object.values(options.answersByQuestionId || {}).filter(item => isAnswerPresent(item?.answer)).length;
        const statusMessage = answeredCount > 0
            ? `Restored ${answeredCount} saved answer${answeredCount === 1 ? '' : 's'}.`
            : 'Ready for answers.';
        setQuestionnaireStatus(statusMessage, 'saved');
        setCloseButton('Answer later', false);
        successOverlay?.classList.add('visible');
    }

    function isAnswerPresent(answer) {
        if (Array.isArray(answer)) return answer.length > 0;
        return String(answer || '').trim().length > 0;
    }

    function collectGeminiAnswers() {
        if (!activeGeminiQuestionnaire?.questions || !aiQuestionnaireForm) return null;
        const answeredAtClient = new Date().toISOString();
        const answersByQuestionId = {};
        let answeredCount = 0;

        activeGeminiQuestionnaire.questions.forEach((question, index) => {
            const fieldName = `gemini-question-${index}`;
            const controls = Array.from(aiQuestionnaireForm.querySelectorAll(`[name="${fieldName}"]`));
            let answer = '';

            if (question.recommendedUiInput === 'multi_select') {
                answer = controls
                    .filter(control => control.checked)
                    .map(control => control.value);
            } else if (question.recommendedUiInput === 'radio' || question.recommendedUiInput === 'yes_no') {
                answer = controls.find(control => control.checked)?.value || '';
            } else {
                answer = controls[0]?.value?.trim() || '';
            }

            if (isAnswerPresent(answer)) {
                answeredCount += 1;
            }

            answersByQuestionId[question.storageKey] = {
                order: question.order,
                questionId: question.questionId,
                targetScope: question.targetScope,
                questionText: question.questionText,
                recommendedUiInput: question.recommendedUiInput,
                answer,
                answeredAtClient
            };
        });

        return {
            answersByQuestionId,
            answeredCount,
            totalQuestions: activeGeminiQuestionnaire.questions.length,
            answeredAtClient
        };
    }

    async function saveGeminiAnswers() {
        const firebaseBridge = getFirebaseBridge();
        const answerPayload = collectGeminiAnswers();
        if (!activeGeminiSubmissionId || !answerPayload || !firebaseBridge?.saveGeminiQuestionnaireAnswers) {
            setQuestionnaireStatus('Unable to save AI answers because the Firebase bridge is unavailable.', 'error');
            return;
        }

        const defaultButtonHTML = btnSaveAiAnswers?.innerHTML || '';
        if (btnSaveAiAnswers) {
            btnSaveAiAnswers.disabled = true;
            btnSaveAiAnswers.innerHTML = `Saving answers... ${getButtonArrowSvg()}`;
        }
        setQuestionnaireStatus('Saving answers to Firebase...', 'saving');

        try {
            await firebaseBridge.saveGeminiQuestionnaireAnswers(activeGeminiSubmissionId, answerPayload, activeGeminiSubmissionPath);
            setQuestionnaireStatus(`Saved ${answerPayload.answeredCount} of ${answerPayload.totalQuestions} answers to Firebase.`, 'saved');
            if (successTitle) successTitle.textContent = 'AI Questionnaire Saved';
            if (successMessage) {
                successMessage.textContent = 'Your triage submission, Gemini-generated questions, and follow-up answers are now linked in Realtime Database.';
            }
            shouldNavigateToDashboard = true;
            setCloseButton('Back to Dashboard', false);
        } catch (error) {
            console.error('Gemini answer save failed:', error);
            setQuestionnaireStatus('Answer save failed. Please try again.', 'error');
        } finally {
            if (btnSaveAiAnswers) {
                btnSaveAiAnswers.disabled = false;
                btnSaveAiAnswers.innerHTML = defaultButtonHTML || `Save AI Answers ${getButtonArrowSvg()}`;
            }
        }
    }

    function setAuthMessage(message = '', state = 'idle') {
        if (!authMessage) return;
        authMessage.textContent = message;
        authMessage.dataset.state = state;
    }

    function getAuthSubmitHTML() {
        if (authSubmit?.classList.contains('submit-button')) {
            const label = authMode === 'register' ? 'Create workspace' : 'Enter workspace';
            return `
                <span class="submit-label">${label}</span>
                <span class="submit-icon" aria-hidden="true">&nearr;</span>
            `;
        }

        return `
            ${authMode === 'register' ? 'Create account' : 'Log in'}
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
        `;
    }

    function setAuthLoading(isLoading, label = 'Working...') {
        if (authSubmit) {
            authSubmit.disabled = isLoading;
            if (authSubmit.classList.contains('submit-button')) {
                authSubmit.classList.toggle('is-loading', isLoading);
                authSubmit.innerHTML = isLoading ? `
                    <span class="submit-label">${label}</span>
                    <span class="submit-icon" aria-hidden="true">&nearr;</span>
                ` : getAuthSubmitHTML();
            } else {
                authSubmit.innerHTML = isLoading ? `
                    ${label}
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
                    </svg>
                ` : getAuthSubmitHTML();
            }
        }
        if (authGoogle) {
            authGoogle.disabled = isLoading;
        }
        authTabs.forEach(tab => {
            tab.disabled = isLoading;
        });
    }

    function setAuthMode(mode) {
        authMode = mode;
        const isRegister = mode === 'register';

        authTabs.forEach(tab => {
            const isActive = tab.dataset.authMode === mode;
            tab.classList.toggle('active', isActive);
            tab.classList.toggle('is-active', isActive);
            tab.setAttribute('aria-selected', String(isActive));
            tab.tabIndex = isActive ? 0 : -1;
        });
        if (authForm) {
            authForm.setAttribute('aria-labelledby', isRegister ? 'auth-tab-register' : 'auth-tab-login');
        }

        if (authNameField) authNameField.hidden = !isRegister;
        if (authConfirmField) authConfirmField.hidden = !isRegister;
        if (authRememberRow) authRememberRow.hidden = isRegister;
        if (authForgotLink) authForgotLink.hidden = isRegister;
        if (authName) authName.required = isRegister;
        if (authConfirmPassword) {
            authConfirmPassword.required = isRegister;
            authConfirmPassword.value = '';
        }
        if (authPassword) {
            authPassword.autocomplete = isRegister ? 'new-password' : 'current-password';
        }
        if (authModeTitle) {
            if (authModeTitle.closest('.auth-heading')) {
                authModeTitle.innerHTML = isRegister ? 'Start with <em>clarity.</em>' : 'Welcome <em>back.</em>';
            } else {
                authModeTitle.textContent = isRegister ? 'Create your workspace' : 'Welcome back';
            }
        }
        if (authModeCopy) {
            authModeCopy.textContent = isRegister
                ? 'Create your workspace and begin mapping your impact.'
                : 'Enter your details to continue to your workspace.';
        }
        if (authSubmit) {
            authSubmit.innerHTML = getAuthSubmitHTML();
        }
        setAuthMessage('');
    }

    function formatAuthError(error) {
        const code = error?.code || '';
        const messages = {
            'auth/email-already-in-use': 'That email already has an account. Try logging in instead.',
            'auth/invalid-email': 'Enter a valid email address.',
            'auth/invalid-credential': 'The email or password is incorrect.',
            'auth/popup-closed-by-user': 'Google sign-in was closed before it finished.',
            'auth/weak-password': 'Use a password with at least 6 characters.',
            'auth/operation-not-allowed': 'This sign-in method is not enabled in Firebase Auth.'
        };
        return messages[code] || 'Authentication failed. Please try again.';
    }

    function redirectToFiles() {
        if (!appShell) {
            navigateToPage(ASSESSMENT_PAGE);
            return;
        }
        if (window.location.hash !== '#files') {
            window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#files`);
        }
    }

    function updateNavForAuth(user) {
        const isSignedIn = Boolean(user);
        if (navLogin) navLogin.hidden = isSignedIn;
        if (navSignup) navSignup.hidden = isSignedIn;
        if (navUser) {
            navUser.hidden = !isSignedIn;
            navUser.textContent = user?.displayName || user?.email || 'Signed in';
            navUser.title = user?.email || user?.uid || '';
        }
        if (navLogout) navLogout.hidden = !isSignedIn;
    }

    function showSignedOutState() {
        activeAccountId = null;
        draftId = null;
        restoredSubmittedSubmissionId = null;
        restoredSubmittedSubmission = null;
        autosaveReady = false;
        window.clearTimeout(autosaveTimer);

        if (!authScreen && appShell) {
            navigateToPage(LOGIN_PAGE);
            return;
        }

        document.body.classList.add('auth-pending');
        document.body.classList.remove('app-active');
        if (authScreen) authScreen.hidden = false;
        if (appShell) appShell.hidden = true;
        updateNavForAuth(null);
        setSaveStatus('Sign in to save progress', 'idle');
        setAuthMode(window.location.hash === '#register' ? 'register' : 'login');
    }

    function showAuthenticatedState(user) {
        const changedAccount = activeAccountId !== user.uid;
        activeAccountId = user.uid;
        draftId = getOrCreateDraftId();

        if (!appShell) {
            updateNavForAuth(user);
            navigateToPage(ASSESSMENT_PAGE);
            return;
        }

        document.body.classList.remove('auth-pending');
        document.body.classList.add('app-active');
        if (authScreen) authScreen.hidden = true;
        if (appShell) appShell.hidden = false;
        updateNavForAuth(user);
        redirectToFiles();

        if (changedAccount) {
            autosaveReady = false;
            goToStep(1);
            window.setTimeout(() => {
                restoreSavedProgress().catch(error => {
                    console.error('Saved assessment restore failed:', error);
                    autosaveReady = true;
                    setSaveStatus('Could not restore saved assessment', 'error');
                });
            }, 0);
        }
    }

    function buildProgressPayload(status = 'draft') {
        if (!draftId) {
            draftId = getOrCreateDraftId();
        }
        const onboardingData = collectFormOnboardingData();
        return {
            draftId,
            accountId: activeAccountId,
            status,
            currentStep,
            totalSteps,
            onboardingData,
            savedAt: new Date().toISOString(),
            source: 'index.html'
        };
    }

    function saveProgressLocally(payload) {
        setStorageItem(getLocalProgressStorageKey(), JSON.stringify(payload));
    }

    function readLocalProgress() {
        const savedProgress = getStorageItem(getLocalProgressStorageKey());
        if (!savedProgress) return null;
        try {
            return JSON.parse(savedProgress);
        } catch (error) {
            console.warn('Saved local progress could not be parsed:', error);
            return null;
        }
    }

    async function saveProgress({ manual = false } = {}) {
        if (!activeAccountId) {
            setSaveStatus('Sign in to save progress', 'error');
            return null;
        }

        if (manual && btnSaveProgress) {
            btnSaveProgress.disabled = true;
            btnSaveProgress.innerHTML = `
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
                </svg>
                Saving...
            `;
            setSaveStatus('Saving...', 'saving');
        }

        const payload = buildProgressPayload('draft');
        saveProgressLocally(payload);

        const firebaseBridge = getFirebaseBridge();
        if (!firebaseBridge?.saveOnboardingProgress) {
            setSaveStatus('Saved locally', 'saved');
            if (manual && btnSaveProgress) {
                btnSaveProgress.disabled = false;
                btnSaveProgress.innerHTML = saveButtonDefaultHTML;
            }
            return payload;
        }

        try {
            await firebaseBridge.saveOnboardingProgress(draftId, payload);
            setSaveStatus(manual ? 'Saved to Firebase' : 'Autosaved', 'saved');
        } catch (error) {
            console.error('Firebase progress save failed:', error);
            setSaveStatus('Saved locally. Firebase retry needed.', 'error');
        } finally {
            if (manual && btnSaveProgress) {
                btnSaveProgress.disabled = false;
                btnSaveProgress.innerHTML = saveButtonDefaultHTML;
            }
        }

        return payload;
    }

    function scheduleProgressSave() {
        if (!autosaveReady || isRestoringProgress || !activeAccountId) return;
        window.clearTimeout(autosaveTimer);
        setSaveStatus('Saving...', 'saving');
        autosaveTimer = window.setTimeout(() => {
            saveProgress().catch(error => {
                console.error('Autosave failed:', error);
                setSaveStatus('Autosave failed', 'error');
            });
        }, AUTOSAVE_DELAY_MS);
    }

    // ========================
    // Step Navigation
    // ========================
    function goToStep(step) {
        if (step < 1 || step > totalSteps) return;

        currentStep = step;

        // Animate form steps
        formSteps.forEach(s => s.classList.remove('active'));
        const nextFormStep = document.getElementById(`form-step-${step}`);
        if (nextFormStep) {
            nextFormStep.classList.add('active');
            nextFormStep.style.animation = 'none';
            nextFormStep.offsetHeight; // Reflow
            nextFormStep.style.animation = '';
        }

        // Update progress tracker sidebar
        progressSteps.forEach((ps, idx) => {
            const stepNum = idx + 1;
            ps.classList.remove('active', 'completed');
            if (stepNum === currentStep) {
                ps.classList.add('active');
            } else if (stepNum < currentStep) {
                ps.classList.add('completed');
            }
        });

        // Update navigation dots
        stepDots.forEach((dot, idx) => {
            const dotStep = idx + 1;
            dot.classList.remove('active', 'completed');
            if (dotStep === currentStep) {
                dot.classList.add('active');
            } else if (dotStep < currentStep) {
                dot.classList.add('completed');
            }
        });

        // Update button states
        if (btnBack) {
            btnBack.disabled = currentStep === 1;
        }

        if (btnNext) {
            if (currentStep === totalSteps && restoredSubmittedSubmissionId) {
                btnNext.innerHTML = `
                    Continue to Gemini
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
                `;
                btnNext.classList.add('btn-submit');
            } else if (currentStep === totalSteps) {
                btnNext.innerHTML = `
                    Complete Setup
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
                `;
                btnNext.classList.add('btn-submit');
            } else {
                btnNext.innerHTML = `
                    Continue
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
                `;
                btnNext.classList.remove('btn-submit');
            }
        }

        scheduleProgressSave();

        // Scroll form panel to top smoothly
        formPanelEl?.scrollTo({ top: 0, behavior: 'smooth' });
    }

    if (btnNext) {
        btnNext.addEventListener('click', () => {
            if (currentStep === totalSteps) {
                if (restoredSubmittedSubmissionId) {
                    const resumePromise = restoredSubmittedSubmission
                        ? resumeSubmittedAssessment(restoredSubmittedSubmission)
                        : restoreSavedProgress();
                    resumePromise.catch(error => {
                        console.error('Could not continue submitted assessment:', error);
                        setSaveStatus('Could not continue to Gemini', 'error');
                    });
                    return;
                }
                handleSubmit();
            } else {
                goToStep(currentStep + 1);
            }
        });
    }

    if (btnBack) {
        btnBack.addEventListener('click', () => {
            goToStep(currentStep - 1);
        });
    }

    // Make step dots and sidebar progress steps clickable for easy debugging & fast walkthroughs
    stepDots.forEach(dot => {
        dot.addEventListener('click', () => {
            const step = parseInt(dot.dataset.step);
            goToStep(step);
        });
    });

    progressSteps.forEach(ps => {
        ps.addEventListener('click', () => {
            const step = parseInt(ps.dataset.step);
            goToStep(step);
        });
    });

    authTabs.forEach(tab => {
        tab.addEventListener('click', () => {
            setAuthMode(tab.dataset.authMode || 'login');
        });

        tab.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
            event.preventDefault();
            const nextTab = tab.dataset.authMode === 'login'
                ? document.querySelector('[data-auth-mode="register"]')
                : document.querySelector('[data-auth-mode="login"]');
            nextTab?.focus();
            setAuthMode(nextTab?.dataset.authMode || 'login');
        });
    });

    if (authPasswordToggle && authPassword) {
        authPasswordToggle.addEventListener('click', () => {
            const shouldShowPassword = authPassword.type === 'password';
            authPassword.type = shouldShowPassword ? 'text' : 'password';
            authPasswordToggle.setAttribute('aria-pressed', String(shouldShowPassword));
            authPasswordToggle.setAttribute('aria-label', shouldShowPassword ? 'Hide password' : 'Show password');
            authPassword.focus();
        });
    }

    if (navLogin) {
        navLogin.addEventListener('click', (event) => {
            event.preventDefault();
            if (!authScreen) {
                navigateToPage(LOGIN_PAGE);
                return;
            }
            setAuthMode('login');
            authScreen?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    }

    if (navSignup) {
        navSignup.addEventListener('click', (event) => {
            event.preventDefault();
            if (!authScreen) {
                navigateToPage(LOGIN_PAGE, '#register');
                return;
            }
            setAuthMode('register');
            window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#register`);
            authScreen?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    }

    if (authForm) {
        authForm.addEventListener('submit', async (event) => {
            event.preventDefault();

            const firebaseBridge = getFirebaseBridge();
            if (!firebaseBridge) {
                setAuthMessage('Firebase is still loading. Try again in a moment.', 'error');
                return;
            }

            const email = authEmail?.value.trim();
            const password = authPassword?.value || '';

            if (!email || !password) {
                setAuthMessage('Enter your email and password.', 'error');
                return;
            }

            if (authMode === 'register') {
                const displayName = authName?.value.trim();
                const confirmPassword = authConfirmPassword?.value || '';

                if (!displayName) {
                    setAuthMessage('Enter your name to create the account.', 'error');
                    return;
                }

                if (password !== confirmPassword) {
                    setAuthMessage('Passwords do not match.', 'error');
                    return;
                }

                try {
                    setAuthLoading(true, 'Creating...');
                    setAuthMessage('Creating secure workspace...', 'saving');
                    await firebaseBridge.registerWithEmail({ email, password, displayName });
                    setAuthMessage('Account created. Opening your files...', 'success');
                } catch (error) {
                    console.error('Registration failed:', error);
                    setAuthMessage(formatAuthError(error), 'error');
                } finally {
                    setAuthLoading(false);
                }
                return;
            }

            try {
                setAuthLoading(true, 'Logging in...');
                setAuthMessage('Checking credentials...', 'saving');
                await firebaseBridge.signInWithEmail(email, password);
                setAuthMessage('Logged in. Opening your files...', 'success');
            } catch (error) {
                console.error('Login failed:', error);
                setAuthMessage(formatAuthError(error), 'error');
            } finally {
                setAuthLoading(false);
            }
        });
    }

    if (authGoogle) {
        authGoogle.addEventListener('click', async () => {
            const firebaseBridge = getFirebaseBridge();
            if (!firebaseBridge?.signInWithGoogle) {
                setAuthMessage('Google sign-in is unavailable right now.', 'error');
                return;
            }

            try {
                setAuthLoading(true, 'Opening...');
                setAuthMessage('Opening Google sign-in...', 'saving');
                await firebaseBridge.signInWithGoogle();
                setAuthMessage('Google account connected. Opening your files...', 'success');
            } catch (error) {
                console.error('Google sign-in failed:', error);
                setAuthMessage(formatAuthError(error), 'error');
            } finally {
                setAuthLoading(false);
            }
        });
    }

    if (navLogout) {
        navLogout.addEventListener('click', async () => {
            const firebaseBridge = getFirebaseBridge();
            if (!firebaseBridge?.signOut) return;

            navLogout.disabled = true;
            try {
                await firebaseBridge.signOut();
                window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#login`);
                window.location.reload();
            } catch (error) {
                console.error('Sign out failed:', error);
                navLogout.disabled = false;
            }
        });
    }

    const firebaseBridge = getFirebaseBridge();
    if (firebaseBridge?.onAuthStateChanged) {
        firebaseBridge.onAuthStateChanged(user => {
            if (user) {
                showAuthenticatedState(user);
            } else {
                showSignedOutState();
            }
        });
    } else {
        showSignedOutState();
        setAuthMessage('Firebase could not initialize. Check your connection and Firebase configuration.', 'error');
    }

    // ========================
    // Conditional Fields Logic
    // ========================

    // Generic helper for toggle groups (Yes/No Buttons)
    function setupToggleGroup(groupId, onChange) {
        const container = document.getElementById(groupId);
        if (!container) return;

        const buttons = container.querySelectorAll('.toggle-btn');
        buttons.forEach(btn => {
            btn.addEventListener('click', () => {
                buttons.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                if (onChange) {
                    onChange(btn.dataset.value);
                }
            });
        });
    }

    // Show/Hide conditional sections helper
    function toggleCondition(elId, show) {
        const el = document.getElementById(elId);
        if (!el) return;
        if (show) {
            el.classList.remove('hidden');
        } else {
            el.classList.add('hidden');
        }
    }

    // Setup toggles
    setupToggleGroup('toggle-base-year', (val) => {
        toggleCondition('group-base-year-select', val === 'yes');
    });

    const checkMnaChange = () => {
        const acquires = document.querySelector('#toggle-acquire .toggle-btn.active')?.dataset.value === 'yes';
        const divests = document.querySelector('#toggle-divest .toggle-btn.active')?.dataset.value === 'yes';
        toggleCondition('group-operations-change-pct', acquires || divests);
    };
    setupToggleGroup('toggle-acquire', checkMnaChange);
    setupToggleGroup('toggle-divest', checkMnaChange);

    // Baseline Significance Threshold Radios
    document.querySelectorAll('input[name="threshold"]').forEach(rad => {
        rad.addEventListener('change', () => {
            toggleCondition('group-custom-threshold', rad.value === 'custom');
        });
    });

    setupToggleGroup('toggle-own-subsidiaries', (val) => {
        toggleCondition('group-subsidiary-table', val === 'yes');
    });

    setupToggleGroup('toggle-exclusions', (val) => {
        toggleCondition('group-exclusions-detail', val === 'yes');
    });

    // Facilities check logic (leased utilities visibility)
    const totalBld = document.getElementById('total-buildings');
    const ownedBld = document.getElementById('owned-buildings');
    const leasedBld = document.getElementById('leased-buildings');

    const evaluateLeasedUtilities = () => {
        const leasedCount = parseInt(leasedBld.value) || 0;
        toggleCondition('group-leased-utilities', leasedCount > 0);
    };

    if (totalBld && ownedBld && leasedBld) {
        totalBld.addEventListener('input', () => {
            const tot = parseInt(totalBld.value) || 0;
            // auto split defaults to owned
            ownedBld.value = tot;
            leasedBld.value = 0;
            evaluateLeasedUtilities();
        });
        ownedBld.addEventListener('input', () => {
            const tot = parseInt(totalBld.value) || 0;
            const owned = parseInt(ownedBld.value) || 0;
            leasedBld.value = Math.max(0, tot - owned);
            evaluateLeasedUtilities();
        });
        leasedBld.addEventListener('input', () => {
            const tot = parseInt(totalBld.value) || 0;
            const leased = parseInt(leasedBld.value) || 0;
            ownedBld.value = Math.max(0, tot - leased);
            evaluateLeasedUtilities();
        });
    }

    setupToggleGroup('toggle-stationary-fuel', (val) => {
        toggleCondition('group-stationary-fuels-chips', val === 'yes');
    });

    setupToggleGroup('toggle-backup-generator');

    setupToggleGroup('toggle-has-hvac', (val) => {
        toggleCondition('group-hvac-recharge', val === 'yes');
    });
    setupToggleGroup('toggle-hvac-refills');

    setupToggleGroup('toggle-renewables', (val) => {
        toggleCondition('group-recs', val === 'yes');
    });

    setupToggleGroup('toggle-biogenic');

    setupToggleGroup('toggle-own-vehicles', (val) => {
        toggleCondition('group-fleet-tracking', val === 'yes');
    });

    setupToggleGroup('toggle-raw-materials', (val) => {
        toggleCondition('group-material-categories', val === 'yes');
    });

    setupToggleGroup('toggle-capital-goods');

    setupToggleGroup('toggle-has-cloud', (val) => {
        toggleCondition('group-cloud-energy', val === 'yes');
    });

    setupToggleGroup('toggle-business-travel', (val) => {
        toggleCondition('group-travel-gray-fleet', val === 'yes');
    });
    setupToggleGroup('toggle-gray-fleet');

    setupToggleGroup('toggle-is-landlord');

    setupToggleGroup('toggle-product-needs-energy', (val) => {
        toggleCondition('group-product-disposal', val === 'yes');
    });

    setupToggleGroup('toggle-is-franchisor', (val) => {
        toggleCondition('group-franchise-utilities', val === 'yes');
    });

    setupToggleGroup('toggle-is-finance-firm', (val) => {
        toggleCondition('group-financed-emissions', val === 'yes');
    });
    setupToggleGroup('toggle-financed-reported');

    // ========================
    // Custom Chip Interaction
    // ========================
    document.querySelectorAll('.chip').forEach(chip => {
        chip.addEventListener('click', (e) => {
            e.preventDefault();
            chip.classList.toggle('selected');

            // bounce micro-animation
            chip.style.transform = 'scale(0.96)';
            setTimeout(() => {
                chip.style.transform = '';
            }, 100);
        });
    });

    // ========================
    // Autocomplete Lookup
    // ========================
    const classCodeInput = document.getElementById('class-code');
    const suggestionsBox = document.getElementById('suggestions-class-code');

    if (classCodeInput && suggestionsBox) {
        classCodeInput.addEventListener('input', () => {
            const query = classCodeInput.value.toLowerCase().trim();
            suggestionsBox.innerHTML = '';

            if (!query) {
                suggestionsBox.classList.remove('active');
                return;
            }

            const matches = classCodes.filter(item =>
                item.label.toLowerCase().includes(query) || item.code.includes(query)
            );

            if (matches.length > 0) {
                matches.forEach(item => {
                    const optionEl = document.createElement('div');
                    optionEl.className = 'autocomplete-suggestion';
                    optionEl.textContent = item.label;
                    optionEl.addEventListener('click', () => {
                        classCodeInput.value = item.code;
                        suggestionsBox.classList.remove('active');
                    });
                    suggestionsBox.appendChild(optionEl);
                });
                suggestionsBox.classList.add('active');
            } else {
                suggestionsBox.classList.remove('active');
            }
        });

        // Hide when clicking outside
        document.addEventListener('click', (e) => {
            if (!classCodeInput.contains(e.target) && !suggestionsBox.contains(e.target)) {
                suggestionsBox.classList.remove('active');
            }
        });
    }

    // ========================
    // Tag Manager (Geographic primary facilities)
    // ========================
    const tagInput = document.getElementById('tag-input-facilities');
    const tagsList = document.getElementById('tags-list-facilities');
    const facilitiesTags = new Set();

    function renderTags() {
        if (!tagsList) return;
        tagsList.innerHTML = '';
        facilitiesTags.forEach(tag => {
            const tagEl = document.createElement('div');
            tagEl.className = 'tag-item';
            tagEl.innerHTML = `
                <span>${tag}</span>
                <button type="button" class="btn-remove-tag" data-tag="${tag}">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="18" y1="6" x2="6" y2="18"></line>
                        <line x1="6" y1="6" x2="18" y2="18"></line>
                    </svg>
                </button>
            `;
            // Remove function
            tagEl.querySelector('.btn-remove-tag').addEventListener('click', () => {
                facilitiesTags.delete(tag);
                renderTags();
                scheduleProgressSave();
            });
            tagsList.appendChild(tagEl);
        });
    }

    if (tagInput) {
        tagInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const tagValue = tagInput.value.trim();
                if (tagValue && !facilitiesTags.has(tagValue)) {
                    facilitiesTags.add(tagValue);
                    renderTags();
                    tagInput.value = '';
                    scheduleProgressSave();
                }
            }
        });
    }

    // ========================
    // Dynamic Subsidiary Table
    // ========================
    const btnAddSubsidiary = document.getElementById('btn-add-subsidiary');
    const subsidiaryRowsContainer = document.getElementById('subsidiary-rows');

    function createSubsidiaryRow(subsidiary = {}) {
        if (!subsidiaryRowsContainer) return;

        const row = document.createElement('tr');
        row.innerHTML = `
            <td><input type="text" class="sub-name" placeholder="Entity name e.g., CarbonLens Europe"></td>
            <td><input type="number" class="sub-pct" min="0" max="100" placeholder="e.g. 80%"></td>
            <td>
                <div class="toggle-group table-toggle">
                    <button type="button" class="toggle-btn active" data-value="yes">Yes</button>
                    <button type="button" class="toggle-btn" data-value="no">No</button>
                </div>
            </td>
            <td>
                <button type="button" class="btn-delete-row">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="3 6 5 6 21 6"></polyline>
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                    </svg>
                </button>
            </td>
        `;

        // Bind delete row
        row.querySelector('.btn-delete-row').addEventListener('click', () => {
            row.style.opacity = '0';
            row.style.transform = 'translateY(-10px)';
            setTimeout(() => row.remove(), 200);
        });

        // Bind inner toggle
        const innerToggle = row.querySelector('.table-toggle');
        const toggles = innerToggle.querySelectorAll('.toggle-btn');
        toggles.forEach(btn => {
            btn.addEventListener('click', () => {
                toggles.forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
            });
        });

        row.querySelector('.sub-name').value = subsidiary.name || '';
        row.querySelector('.sub-pct').value = subsidiary.percentage || '';
        const controlValue = subsidiary.hasOperationalControl === false ? 'no' : 'yes';
        toggles.forEach(btn => {
            btn.classList.toggle('active', btn.dataset.value === controlValue);
        });

        subsidiaryRowsContainer.appendChild(row);
    }

    if (btnAddSubsidiary) {
        btnAddSubsidiary.addEventListener('click', () => {
            createSubsidiaryRow();
        });

        // Add one initial row by default
        createSubsidiaryRow();
    }

    // ========================
    // Submit Handler
    // ========================
    function collectFormOnboardingData() {
        // Step 1
        formData.orgName = document.getElementById('org-name')?.value || '';
        formData.sector = document.getElementById('sector')?.value || '';
        formData.classCode = document.getElementById('class-code')?.value || '';
        formData.hqCountry = document.getElementById('hq-country')?.value || '';
        formData.totalCountries = document.getElementById('total-countries')?.value || '1';
        formData.primaryFacilityLocations = Array.from(facilitiesTags);
        formData.reportingPeriod = {
            start: document.getElementById('period-start')?.value || '',
            end: document.getElementById('period-end')?.value || ''
        };
        formData.hasBaseYear = document.querySelector('#toggle-base-year .toggle-btn.active')?.dataset.value === 'yes';
        formData.baseYear = formData.hasBaseYear ? (document.getElementById('base-year')?.value || '') : null;
        formData.acquiredAssets = document.querySelector('#toggle-acquire .toggle-btn.active')?.dataset.value === 'yes';
        formData.divestedAssets = document.querySelector('#toggle-divest .toggle-btn.active')?.dataset.value === 'yes';
        formData.operationsChangePct = (formData.acquiredAssets || formData.divestedAssets) ? (document.getElementById('change-pct')?.value || '') : null;
        formData.recalcThreshold = document.querySelector('input[name="threshold"]:checked')?.value || '5';
        if (formData.recalcThreshold === 'custom') {
            formData.recalcThresholdCustom = document.getElementById('custom-threshold-input')?.value || '';
        } else {
            formData.recalcThresholdCustom = null;
        }
        formData.revenueCurrency = document.getElementById('currency')?.value || 'USD';
        formData.revenue = document.getElementById('gross-revenue')?.value || '';
        formData.employeeHeadcount = document.getElementById('headcount')?.value || '';

        // Step 2
        formData.consolidationMethod = document.querySelector('input[name="consolidation-method"]:checked')?.value || 'operational';
        formData.hasSubsidiaries = document.querySelector('#toggle-own-subsidiaries .toggle-btn.active')?.dataset.value === 'yes';
        formData.subsidiaries = [];
        if (formData.hasSubsidiaries && subsidiaryRowsContainer) {
            const rows = subsidiaryRowsContainer.querySelectorAll('tr');
            rows.forEach(r => {
                const name = r.querySelector('.sub-name')?.value || '';
                const pct = r.querySelector('.sub-pct')?.value || '';
                const control = r.querySelector('.table-toggle .toggle-btn.active')?.dataset.value === 'yes';
                if (name) {
                    formData.subsidiaries.push({ name, percentage: pct, hasOperationalControl: control });
                }
            });
        }
        formData.hasExclusions = document.querySelector('#toggle-exclusions .toggle-btn.active')?.dataset.value === 'yes';
        formData.exclusionsJustification = formData.hasExclusions ? (document.getElementById('exclusions-justification')?.value || '') : '';

        // Step 3
        formData.totalBuildings = document.getElementById('total-buildings')?.value || '0';
        formData.ownedBuildings = document.getElementById('owned-buildings')?.value || '0';
        formData.leasedBuildings = document.getElementById('leased-buildings')?.value || '0';
        formData.leasedMetersType = (parseInt(formData.leasedBuildings) > 0) ? (document.querySelector('input[name="leased-meters"]:checked')?.value || 'dedicated') : null;
        formData.burnsFuelOnSite = document.querySelector('#toggle-stationary-fuel .toggle-btn.active')?.dataset.value === 'yes';
        formData.fuelsBurned = [];
        if (formData.burnsFuelOnSite) {
            formData.fuelsBurned = Array.from(document.querySelectorAll('#grid-stationary-fuels .chip.selected')).map(c => c.dataset.value);
        }
        formData.hasBackupGenerator = document.querySelector('#toggle-backup-generator .toggle-btn.active')?.dataset.value === 'yes';
        formData.hasHVAC = document.querySelector('#toggle-has-hvac .toggle-btn.active')?.dataset.value === 'yes';
        formData.hvacRechargeRefills = formData.hasHVAC ? (document.querySelector('#toggle-hvac-refills .toggle-btn.active')?.dataset.value || 'dontknow') : null;
        formData.hasRenewableEnergy = document.querySelector('#toggle-renewables .toggle-btn.active')?.dataset.value === 'yes';
        formData.recsOwnership = formData.hasRenewableEnergy ? (document.querySelector('input[name="recs-method"]:checked')?.value || 'retain') : null;
        formData.burnsBiogenicEnergy = document.querySelector('#toggle-biogenic .toggle-btn.active')?.dataset.value === 'yes';

        // Step 4
        formData.ownsFleetVehicles = document.querySelector('#toggle-own-vehicles .toggle-btn.active')?.dataset.value === 'yes';
        formData.fleetTrackingMethod = formData.ownsFleetVehicles ? (document.querySelector('input[name="fleet-tracking"]:checked')?.value || 'fuel') : null;
        formData.upstreamLogistics = document.querySelector('input[name="upstream-shipping"]:checked')?.value || 'own';
        formData.downstreamLogistics = document.querySelector('input[name="downstream-shipping"]:checked')?.value || 'pay-third';

        // Step 5
        formData.purchasesRawMaterials = document.querySelector('#toggle-raw-materials .toggle-btn.active')?.dataset.value === 'yes';
        formData.materialCategories = [];
        if (formData.purchasesRawMaterials) {
            formData.materialCategories = Array.from(document.querySelectorAll('#grid-material-categories .chip.selected')).map(c => c.dataset.value);
        }
        formData.madeCapitalPurchases = document.querySelector('#toggle-capital-goods .toggle-btn.active')?.dataset.value === 'yes';
        formData.wasteDisposalPractices = Array.from(document.querySelectorAll('#grid-waste-disposal .chip.selected')).map(c => c.dataset.value);
        formData.usesCloudComputing = document.querySelector('#toggle-has-cloud .toggle-btn.active')?.dataset.value === 'yes';
        formData.cloudEnergyMetricsAvailable = formData.usesCloudComputing ? (document.querySelector('input[name="cloud-metric"]:checked')?.value || 'exact') : null;

        // Step 6
        formData.hasBusinessTravel = document.querySelector('#toggle-business-travel .toggle-btn.active')?.dataset.value === 'yes';
        formData.hasGrayFleet = formData.hasBusinessTravel ? (document.querySelector('#toggle-gray-fleet .toggle-btn.active')?.dataset.value === 'yes') : false;
        formData.employeeWorkModel = document.querySelector('input[name="work-model"]:checked')?.value || 'office';
        formData.commuteTrackingMethod = document.querySelector('input[name="commute-track"]:checked')?.value || 'survey';

        // Step 7
        formData.isLandlord = document.querySelector('#toggle-is-landlord .toggle-btn.active')?.dataset.value === 'yes';
        formData.productRequiresEnergy = document.querySelector('#toggle-product-needs-energy .toggle-btn.active')?.dataset.value || 'na';
        if (formData.productRequiresEnergy === 'yes') {
            formData.productLifespanYears = document.getElementById('product-lifespan')?.value || '';
            formData.productEndOfLifeDest = document.querySelector('input[name="product-eol"]:checked')?.value || 'trash';
        } else {
            formData.productLifespanYears = null;
            formData.productEndOfLifeDest = null;
        }

        // Step 8
        formData.isFranchisor = document.querySelector('#toggle-is-franchisor .toggle-btn.active')?.dataset.value === 'yes';
        formData.franchiseUtilityPayer = formData.isFranchisor ? (document.querySelector('input[name="franchise-bills"]:checked')?.value || 'corporate') : null;
        formData.isFinanceFirm = document.querySelector('#toggle-is-finance-firm .toggle-btn.active')?.dataset.value === 'yes';
        formData.financedEmissionsReported = formData.isFinanceFirm ? (document.querySelector('#toggle-financed-reported .toggle-btn.active')?.dataset.value === 'yes') : false;

        return JSON.parse(JSON.stringify(formData));
    }

    function setElementValue(id, value) {
        const el = document.getElementById(id);
        if (!el || value === undefined || value === null) return;
        el.value = value;
    }

    function setRadioValue(name, value) {
        if (value === undefined || value === null) return;
        const radios = Array.from(document.querySelectorAll(`input[name="${name}"]`));
        const radio = radios.find(item => item.value === String(value));
        if (!radio) return;
        radio.checked = true;
        radio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function setToggleValue(groupId, value) {
        if (value === undefined || value === null) return;
        const container = document.getElementById(groupId);
        if (!container) return;
        const button = Array.from(container.querySelectorAll('.toggle-btn'))
            .find(btn => btn.dataset.value === String(value));
        if (button) {
            button.click();
        }
    }

    function setBooleanToggleValue(groupId, value) {
        setToggleValue(groupId, value ? 'yes' : 'no');
    }

    function setSelectedChips(gridId, values) {
        const grid = document.getElementById(gridId);
        if (!grid) return;
        const selectedValues = new Set(Array.isArray(values) ? values : []);
        grid.querySelectorAll('.chip').forEach(chip => {
            chip.classList.toggle('selected', selectedValues.has(chip.dataset.value));
        });
    }

    function restoreOnboardingData(data = {}) {
        isRestoringProgress = true;
        try {

            // Step 1
            setElementValue('org-name', data.orgName);
            setElementValue('sector', data.sector);
            setElementValue('class-code', data.classCode);
            setElementValue('hq-country', data.hqCountry);
            setElementValue('total-countries', data.totalCountries);
            facilitiesTags.clear();
            (Array.isArray(data.primaryFacilityLocations) ? data.primaryFacilityLocations : []).forEach(tag => {
                if (tag) facilitiesTags.add(tag);
            });
            renderTags();
            setElementValue('period-start', data.reportingPeriod?.start);
            setElementValue('period-end', data.reportingPeriod?.end);
            setBooleanToggleValue('toggle-base-year', data.hasBaseYear);
            setElementValue('base-year', data.baseYear);
            setBooleanToggleValue('toggle-acquire', data.acquiredAssets);
            setBooleanToggleValue('toggle-divest', data.divestedAssets);
            setElementValue('change-pct', data.operationsChangePct);
            setRadioValue('threshold', data.recalcThreshold || '5');
            setElementValue('custom-threshold-input', data.recalcThresholdCustom);
            setElementValue('currency', data.revenueCurrency);
            setElementValue('gross-revenue', data.revenue);
            setElementValue('headcount', data.employeeHeadcount);

            // Step 2
            setRadioValue('consolidation-method', data.consolidationMethod || 'operational');
            setBooleanToggleValue('toggle-own-subsidiaries', data.hasSubsidiaries);
            if (subsidiaryRowsContainer) {
                subsidiaryRowsContainer.innerHTML = '';
                const subsidiaries = Array.isArray(data.subsidiaries) ? data.subsidiaries : [];
                if (subsidiaries.length > 0) {
                    subsidiaries.forEach(subsidiary => createSubsidiaryRow(subsidiary));
                } else {
                    createSubsidiaryRow();
                }
            }
            setBooleanToggleValue('toggle-exclusions', data.hasExclusions);
            setElementValue('exclusions-justification', data.exclusionsJustification);

            // Step 3
            setElementValue('total-buildings', data.totalBuildings);
            setElementValue('owned-buildings', data.ownedBuildings);
            setElementValue('leased-buildings', data.leasedBuildings);
            evaluateLeasedUtilities();
            setRadioValue('leased-meters', data.leasedMetersType || 'dedicated');
            setBooleanToggleValue('toggle-stationary-fuel', data.burnsFuelOnSite);
            setSelectedChips('grid-stationary-fuels', data.fuelsBurned);
            setBooleanToggleValue('toggle-backup-generator', data.hasBackupGenerator);
            setBooleanToggleValue('toggle-has-hvac', data.hasHVAC);
            setToggleValue('toggle-hvac-refills', data.hvacRechargeRefills || 'dontknow');
            setBooleanToggleValue('toggle-renewables', data.hasRenewableEnergy);
            setRadioValue('recs-method', data.recsOwnership || 'retain');
            setBooleanToggleValue('toggle-biogenic', data.burnsBiogenicEnergy);

            // Step 4
            setBooleanToggleValue('toggle-own-vehicles', data.ownsFleetVehicles);
            setRadioValue('fleet-tracking', data.fleetTrackingMethod || 'fuel');
            setRadioValue('upstream-shipping', data.upstreamLogistics || 'own');
            setRadioValue('downstream-shipping', data.downstreamLogistics || 'pay-third');

            // Step 5
            setBooleanToggleValue('toggle-raw-materials', data.purchasesRawMaterials);
            setSelectedChips('grid-material-categories', data.materialCategories);
            setBooleanToggleValue('toggle-capital-goods', data.madeCapitalPurchases);
            setSelectedChips('grid-waste-disposal', data.wasteDisposalPractices);
            setBooleanToggleValue('toggle-has-cloud', data.usesCloudComputing);
            setRadioValue('cloud-metric', data.cloudEnergyMetricsAvailable || 'exact');

            // Step 6
            setBooleanToggleValue('toggle-business-travel', data.hasBusinessTravel);
            setBooleanToggleValue('toggle-gray-fleet', data.hasGrayFleet);
            setRadioValue('work-model', data.employeeWorkModel || 'office');
            setRadioValue('commute-track', data.commuteTrackingMethod || 'survey');

            // Step 7
            setBooleanToggleValue('toggle-is-landlord', data.isLandlord);
            setToggleValue('toggle-product-needs-energy', data.productRequiresEnergy || 'na');
            setElementValue('product-lifespan', data.productLifespanYears);
            setRadioValue('product-eol', data.productEndOfLifeDest || 'trash');

            // Step 8
            setBooleanToggleValue('toggle-is-franchisor', data.isFranchisor);
            setRadioValue('franchise-bills', data.franchiseUtilityPayer || 'corporate');
            setBooleanToggleValue('toggle-is-finance-firm', data.isFinanceFirm);
            setBooleanToggleValue('toggle-financed-reported', data.financedEmissionsReported);
        } finally {
            isRestoringProgress = false;
        }
    }

    async function showExistingGeminiQuestionnaire(submission) {
        const submissionId = submission?.submissionId || submission?.id;
        if (!submissionId) return false;

        const firebaseBridge = getFirebaseBridge();
        const questionnairePath = submission?.geminiQuestionnaire?.databasePath || "";
        const savedQuestionnaire = firebaseBridge?.loadGeminiQuestionnaire
            ? await firebaseBridge.loadGeminiQuestionnaire(submissionId, questionnairePath)
            : null;

        if (!savedQuestionnaire) return false;

        const questions = normalizeStoredGeminiQuestionnaire(savedQuestionnaire);
        if (questions.length === 0) return false;

        renderGeminiQuestionnaire(
            submissionId,
            questions,
            savedQuestionnaire.databasePath || questionnairePath,
            {
                answersByQuestionId: savedQuestionnaire.answersByQuestionId || {},
                submissionPath: submission.databasePath
            }
        );
        setSaveStatus('Assessment already submitted. Gemini questions restored.', 'saved');
        return true;
    }

    async function generateGeminiForSubmittedAssessment(submission) {
        const submissionId = submission?.submissionId || submission?.id;
        const firebaseBridge = getFirebaseBridge();
        if (!submissionId || !firebaseBridge?.saveGeminiQuestionnaire) return;

        showGeminiLoadingState();
        try {
            setSaveStatus('Assessment found. Generating Gemini questionnaire...', 'saving');
            const geminiResult = await requestGeminiQuestionnaire(submission, submissionId);
            const questionnairePayload = buildGeminiQuestionnairePayload({
                submissionId,
                firebaseSubmission: submission,
                geminiResult
            });
            const questionnairePath = await firebaseBridge.saveGeminiQuestionnaire(
                submissionId,
                questionnairePayload,
                submission.databasePath
            );
            restoredSubmittedSubmission = {
                ...submission,
                geminiQuestionnaire: {
                    questionnaireId: submissionId,
                    databasePath: questionnairePath,
                    status: 'questions_generated'
                }
            };
            renderGeminiQuestionnaire(submissionId, geminiResult.questions, questionnairePath, {
                submissionPath: submission.databasePath
            });
            setSaveStatus('Gemini questionnaire ready', 'saved');
        } catch (geminiError) {
            console.error('Gemini questionnaire generation failed:', geminiError);
            if (firebaseBridge.markGeminiQuestionnaireFailed) {
                try {
                    await firebaseBridge.markGeminiQuestionnaireFailed(submissionId, {
                        errorMessage: geminiError?.message || 'Gemini questionnaire generation failed.',
                        failedAtClient: new Date().toISOString()
                    }, submission.databasePath);
                } catch (statusError) {
                    console.warn('Gemini failure status could not be saved:', statusError);
                }
            }
            showGeminiFailureState(geminiError);
            setSaveStatus('Assessment found. Gemini questionnaire failed.', 'error');
        }
    }

    async function resumeSubmittedAssessment(submission) {
        if (!submission?.onboardingData) return false;

        restoredSubmittedSubmissionId = submission.submissionId || submission.id || null;
        restoredSubmittedSubmission = submission;
        if (submission.draftId) {
            draftId = submission.draftId;
            setStorageItem(getDraftIdStorageKey(), draftId);
        }

        removeStorageItem(getLocalProgressStorageKey());
        const previousAutosaveReady = autosaveReady;
        autosaveReady = false;
        try {
            restoreOnboardingData(submission.onboardingData);
            goToStep(totalSteps);
        } finally {
            autosaveReady = previousAutosaveReady;
        }
        setSaveStatus('Assessment already submitted. Continuing to Gemini.', 'saved');

        const geminiStatus = submission?.geminiQuestionnaire?.status || '';
        if (geminiStatus && geminiStatus !== 'generation_failed') {
            const restoredQuestions = await showExistingGeminiQuestionnaire(submission);
            if (restoredQuestions) {
                return true;
            }
        }

        await generateGeminiForSubmittedAssessment(submission);
        return true;
    }

    async function restoreSavedProgress() {
        if (!activeAccountId || !appShell) return;
        setSaveStatus('Checking saved assessment...', 'saving');

        const firebaseBridge = getFirebaseBridge();
        if (firebaseBridge?.loadLatestOnboardingSubmission) {
            try {
                const latestSubmission = await firebaseBridge.loadLatestOnboardingSubmission();
                if (latestSubmission?.onboardingData) {
                    await resumeSubmittedAssessment(latestSubmission);
                    autosaveReady = true;
                    return;
                }
            } catch (error) {
                console.warn('Submitted assessment lookup failed:', error);
            }
        }

        const localProgress = readLocalProgress();
        if (localProgress?.status === 'draft' && localProgress.onboardingData) {
            restoreOnboardingData(localProgress.onboardingData);
            goToStep(localProgress.currentStep || 1);
            setSaveStatus('Restored saved progress', 'saved');
            autosaveReady = true;
            return;
        }

        if (!firebaseBridge?.loadOnboardingProgress) {
            autosaveReady = true;
            return;
        }

        try {
            const remoteProgress = await firebaseBridge.loadOnboardingProgress(draftId);
            if (remoteProgress?.status === 'draft' && remoteProgress.onboardingData) {
                restoreOnboardingData(remoteProgress.onboardingData);
                saveProgressLocally(remoteProgress);
                goToStep(remoteProgress.currentStep || 1);
                setSaveStatus('Restored saved progress', 'saved');
            } else {
                setSaveStatus('No saved assessment found', 'idle');
            }
        } catch (error) {
            console.warn('Firebase progress restore failed:', error);
            setSaveStatus('Could not check saved progress', 'error');
        } finally {
            autosaveReady = true;
        }
    }

    async function handleSubmit() {
        const onboardingData = collectFormOnboardingData();
        const submittedDraftId = draftId;
        const firebaseBridge = getFirebaseBridge();
        if (!firebaseBridge?.submitOnboardingData) {
            saveProgressLocally(buildProgressPayload('draft'));
            setSaveStatus('Firebase unavailable. Progress saved locally.', 'error');
            return;
        }

        const nextButtonHTML = btnNext.innerHTML;
        btnNext.disabled = true;
        btnNext.innerHTML = `
            Submitting...
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
            </svg>
        `;
        setSaveStatus('Submitting to Firebase...', 'saving');

        try {
            const submissionId = await firebaseBridge.submitOnboardingData({
                draftId: submittedDraftId,
                status: 'submitted',
                currentStep,
                totalSteps,
                onboardingData,
                submittedAtClient: new Date().toISOString(),
                source: 'index.html'
            });
            restoredSubmittedSubmissionId = submissionId;

            if (firebaseBridge.markOnboardingProgressComplete) {
                try {
                    await firebaseBridge.markOnboardingProgressComplete(submittedDraftId, submissionId);
                } catch (error) {
                    console.warn('Submission saved, but progress status update failed:', error);
                }
            }

            removeStorageItem(getLocalProgressStorageKey());
            removeStorageItem(getDraftIdStorageKey());
            draftId = getOrCreateDraftId();
            setSaveStatus('Submitted to Firebase', 'saved');
            showGeminiLoadingState();

            try {
                setSaveStatus('Generating Gemini questionnaire...', 'saving');
                const storedSubmission = firebaseBridge.loadOnboardingSubmission
                    ? await firebaseBridge.loadOnboardingSubmission(submissionId)
                    : null;
                const firebaseSubmission = storedSubmission || {
                    draftId: submittedDraftId,
                    id: submissionId,
                    submissionId,
                    databasePath: `accounts/${activeAccountId}/companyOnboardingSubmissions/${submissionId}`,
                    status: 'submitted',
                    currentStep,
                    totalSteps,
                    onboardingData,
                    submittedAtClient: new Date().toISOString(),
                    source: 'index.html'
                };
                restoredSubmittedSubmission = firebaseSubmission;
                const geminiResult = await requestGeminiQuestionnaire(firebaseSubmission, submissionId);
                const questionnairePayload = buildGeminiQuestionnairePayload({
                    submissionId,
                    firebaseSubmission,
                    geminiResult
                });
                const submissionPath = firebaseSubmission.databasePath || `accounts/${activeAccountId}/companyOnboardingSubmissions/${submissionId}`;
                const savedQuestionnairePath = await firebaseBridge.saveGeminiQuestionnaire(
                    submissionId,
                    questionnairePayload,
                    submissionPath
                );
                restoredSubmittedSubmission = {
                    ...firebaseSubmission,
                    geminiQuestionnaire: {
                        questionnaireId: submissionId,
                        databasePath: savedQuestionnairePath,
                        status: 'questions_generated'
                    }
                };
                renderGeminiQuestionnaire(submissionId, geminiResult.questions, savedQuestionnairePath, {
                    submissionPath
                });
                setSaveStatus('Gemini questionnaire ready', 'saved');
            } catch (geminiError) {
                console.error('Gemini questionnaire generation failed:', geminiError);
                if (firebaseBridge.markGeminiQuestionnaireFailed) {
                    try {
                        await firebaseBridge.markGeminiQuestionnaireFailed(submissionId, {
                            errorMessage: geminiError?.message || 'Gemini questionnaire generation failed.',
                            failedAtClient: new Date().toISOString()
                        }, `accounts/${activeAccountId}/companyOnboardingSubmissions/${submissionId}`);
                    } catch (statusError) {
                        console.warn('Gemini failure status could not be saved:', statusError);
                    }
                }
                showGeminiFailureState(geminiError);
                setSaveStatus('Submitted. Gemini questionnaire failed.', 'error');
            }

            // Log out completed data object model
            console.log('CarbonLens Onboarding Success. Submission ID:', submissionId, onboardingData);
        } catch (error) {
            console.error('Firebase submission failed:', error);
            saveProgressLocally(buildProgressPayload('draft'));
            setSaveStatus('Submit failed. Progress saved locally.', 'error');
        } finally {
            btnNext.disabled = false;
            btnNext.innerHTML = nextButtonHTML;
        }
    }

    // Success overlay Reset / return button
    if (btnCloseSuccess) {
        btnCloseSuccess.addEventListener('click', () => {
            if (shouldNavigateToDashboard) {
                try {
                    window.sessionStorage.setItem('carbonlens:dashboardNeedsDocuments', 'true');
                    window.sessionStorage.setItem('carbonlens:lastGeminiSubmissionId', activeGeminiSubmissionId || '');
                } catch (error) {
                    console.warn('Could not save dashboard handoff state:', error);
                }
                window.location.assign('dashboard.html#documents');
                return;
            }
            const shouldStayOnCompletedAssessment = Boolean(restoredSubmittedSubmissionId || activeGeminiSubmissionId);
            successOverlay.classList.remove('visible');
            resetGeminiQuestionnaireUi();
            goToStep(shouldStayOnCompletedAssessment ? totalSteps : 1);
            if (shouldStayOnCompletedAssessment) {
                setSaveStatus('Assessment already submitted', 'saved');
            }
        });
    }

    if (aiQuestionnaireForm) {
        aiQuestionnaireForm.addEventListener('submit', (event) => {
            event.preventDefault();
            saveGeminiAnswers();
        });
    }

    if (btnSaveProgress) {
        btnSaveProgress.addEventListener('click', () => {
            saveProgress({ manual: true }).catch(error => {
                console.error('Manual save failed:', error);
                setSaveStatus('Save failed', 'error');
            });
        });
    }

    if (formPanelEl) {
        formPanelEl.addEventListener('input', scheduleProgressSave);
        formPanelEl.addEventListener('change', scheduleProgressSave);
        formPanelEl.addEventListener('click', (event) => {
            if (event.target.closest('.toggle-btn, .chip, .btn-remove-tag, .btn-add-row, .btn-delete-row')) {
                scheduleProgressSave();
            }
        });
    }

    // Staggered entry load animation on fields
    function animateEntrance() {
        const sidePanel = document.getElementById('side-panel');
        const formPanel = document.getElementById('form-panel');
        if (sidePanel) {
            sidePanel.style.opacity = '0';
            sidePanel.style.transform = 'translateX(-20px)';
            sidePanel.style.transition = 'opacity 0.6s ease, transform 0.6s ease';
        }
        if (formPanel) {
            formPanel.style.opacity = '0';
            formPanel.style.transform = 'translateX(20px)';
            formPanel.style.transition = 'opacity 0.6s ease, transform 0.6s ease';
        }

        requestAnimationFrame(() => {
            if (sidePanel) {
                sidePanel.style.opacity = '1';
                sidePanel.style.transform = 'translateX(0)';
            }
            if (formPanel) {
                formPanel.style.opacity = '1';
                formPanel.style.transform = 'translateX(0)';
            }
        });
    }

    animateEntrance();
    goToStep(1);
});
