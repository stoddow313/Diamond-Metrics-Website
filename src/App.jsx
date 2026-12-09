import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import { HOME_BY_ROLE, INTERNAL_ROLES, SUBMITTER_ROLES } from './lib/intake';
import LandingPage from './pages/LandingPage';
import HowItWorksPage from './pages/HowItWorksPage';
import SampleProfilePage from './pages/SampleProfilePage';
import PricingPage from './pages/PricingPage';
import ProgramsPage from './pages/ProgramsPage';
import LoginPage from './pages/LoginPage';
import ClaimPage from './pages/ClaimPage';
import ClaimStaffPage from './pages/ClaimStaffPage';
import { StaffLayout, StaffHomePage, StaffTeamPage, StaffTournamentPage, StaffEventPage } from './pages/staff/StaffPages';
import { CommandLayout, ProductionQueuePage, NewJobPage, JobDetailPage } from './pages/command/CommandPages';
import FeedViewerPage from './pages/command/FeedViewerPage';
import RadarQueuePage from './pages/command/RadarQueuePage';
import RunningQueuePage from './pages/command/RunningQueuePage';
import ReviewPage from './pages/command/ReviewPage';
import OpsPage from './pages/command/OpsPage';
import BulkJobsPage from './pages/command/BulkJobsPage';
import ScorebookPage from './pages/command/ScorebookPage';
import IntakeQueuePage from './pages/command/IntakeQueuePage';
import TournamentOrdersPage from './pages/command/TournamentOrdersPage';
import IntakeRecordPage from './pages/command/IntakeRecordPage';
import { IntakeDeletionsPage, IntakeDeletionRequestPage } from './pages/command/IntakeDeletionsPage';
import TeamPage from './pages/command/TeamPage';
import AdminLayout from './components/admin/AdminLayout';
import AdminPlayersPage from './pages/admin/AdminPlayersPage';
import AdminPlayerEditorPage from './pages/admin/AdminPlayerEditorPage';
import AdminTeamsPage from './pages/admin/AdminTeamsPage';
import AdminSeasonsPage from './pages/admin/AdminSeasonsPage';
import AdminTeamEditorPage from './pages/admin/AdminTeamEditorPage';
import AdminTournamentsPage from './pages/admin/AdminTournamentsPage';
import AdminTournamentEditorPage from './pages/admin/AdminTournamentEditorPage';
import AdminImportsPage from './pages/admin/AdminImportsPage';
import PublicProfilePage from './pages/PublicProfilePage';
import TeamDashboardPage from './pages/TeamDashboardPage';
import LivePage from './pages/LivePage';
import TournamentDashboardPage from './pages/TournamentDashboardPage';
import BlogPage from './pages/BlogPage';
import BaseballFilmingGuidePage from './pages/BaseballFilmingGuidePage';
import YouthBaseballVideoAnalysisPage from './pages/YouthBaseballVideoAnalysisPage';
import BaseballMetricsAges1318Page from './pages/BaseballMetricsAges1318Page';
import { IntakeShell } from './pages/intake/ui';
import { SubmitStartPage, SubmitWizardPage, InternalSubmitterNotice } from './pages/intake/SubmitPages';
import { MySubmissionsPage, SubmissionStatusPage } from './pages/intake/SubmissionPages';
import { SignupRoute, ForgotPasswordPage, ResetPasswordPage, VerifyEmailPage, AccountPage } from './pages/intake/AccountPages';
import FindYourPlayerPage from './pages/FindYourPlayerPage';
import { EventSignupPage, EventRegisteredPage, EventsIndexPage } from './pages/events/EventPages';
import { EventsListPage, EventPage } from './pages/command/EventsPages';
import GiveawayAdminPage from './pages/command/GiveawayAdminPage';
import PlayerIntakeCompletePage from './pages/PlayerIntakeCompletePage';
import { FacilityShell, FacilityGamesPage, FacilityTeamsPage, FacilityRosterPage, FacilityEventsPage, FacilityPeoplePage } from './pages/facility/FacilityPages';
import FacilityGamePage from './pages/facility/FacilityGamePage';
import { FacilitiesListPage, FacilityAdminPage } from './pages/command/FacilitiesPages';
import PrivacyPage from './pages/PrivacyPage';
import GiveawayPage, { GiveawayRulesPage } from './pages/GiveawayPage';

function RoleRoute({ role, children }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== role) return <Navigate to={HOME_BY_ROLE[user.role] || '/login'} replace />;
  return children;
}

// Internal-only surfaces (Command): admin | analyst | reviewer | fulfillment.
// Pass `roles` to narrow further (the server enforces the same rules).
function InternalRoute({ children, roles = INTERNAL_ROLES }) {
  const { user, loading } = useAuth();
  if (loading) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (!INTERNAL_ROLES.includes(user.role)) return <Navigate to={HOME_BY_ROLE[user.role] || '/login'} replace />;
  if (!roles.includes(user.role)) return <Navigate to="/command" replace />;
  return children;
}

// Footage submitters: a customer account, or a coach/player login (each
// resolves to one customer contact). Signing in returns to the same page.
function SubmitterRoute({ children }) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) return null;
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  if (!SUBMITTER_ROLES.includes(user.role)) return <InternalSubmitterNotice />;
  return children;
}

function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/how-it-works" element={<HowItWorksPage />} />
      <Route path="/sample-profile" element={<SampleProfilePage />} />
      <Route path="/pricing" element={<PricingPage />} />
      <Route path="/programs" element={<ProgramsPage />} />
      <Route path="/blog" element={<BlogPage />} />
      <Route path="/blog/how-to-record-baseball-game-video-analysis" element={<BaseballFilmingGuidePage />} />
      <Route path="/blog/why-youth-baseball-video-analysis-matters"element={<YouthBaseballVideoAnalysisPage />} />
      <Route path="/blog/baseball-metrics-ages-13-18" element={<BaseballMetricsAges1318Page />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/signup" element={<SignupRoute />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/account/reset" element={<ResetPasswordPage />} />
      <Route path="/account/verify" element={<VerifyEmailPage />} />
      <Route path="/find-your-player" element={<FindYourPlayerPage />} />
      <Route path="/find-your-player/complete" element={<PlayerIntakeCompletePage />} />
      <Route path="/events" element={<EventsIndexPage />} />
      <Route path="/events/:slug" element={<EventSignupPage />} />
      <Route path="/events/:slug/registered" element={<EventRegisteredPage />} />
      <Route path="/privacy" element={<PrivacyPage />} />
      {/* Direct-link giveaway landing page; intentionally omitted from site navigation. */}
      <Route path="/giveaway" element={<GiveawayPage />} />
      <Route path="/giveaway/official-rules" element={<GiveawayRulesPage />} />
      <Route path="/claim/:token" element={<ClaimPage />} />
      <Route path="/claim-staff/:token" element={<ClaimStaffPage />} />
      <Route path="/p/:slug" element={<PublicProfilePage />} />
      <Route path="/live/:id" element={<LivePage />} />
      <Route path="/teams/:slug" element={<TeamDashboardPage />} />
      <Route path="/tournaments/:slug" element={<TournamentDashboardPage />} />
      <Route path="/me" element={<RoleRoute role="player"><PublicProfilePage portal /></RoleRoute>} />
      {/* Customer footage intake (docs/COMMAND_TDR.md §8) */}
      <Route element={<IntakeShell />}>
        <Route path="/submit" element={<SubmitStartPage />} />
        <Route path="/submit/:publicId" element={<SubmitterRoute><SubmitWizardPage /></SubmitterRoute>} />
        <Route path="/submissions" element={<SubmitterRoute><MySubmissionsPage /></SubmitterRoute>} />
        <Route path="/submissions/:publicId" element={<SubmitterRoute><SubmissionStatusPage /></SubmitterRoute>} />
        <Route path="/account" element={<SubmitterRoute><AccountPage /></SubmitterRoute>} />
      </Route>
      {/* Facility upload workspaces (docs/COMMAND_OPS.md §3.26): the API decides who may open one. */}
      <Route path="/facility/:slug" element={<FacilityShell />}>
        <Route index element={<FacilityGamesPage />} />
        <Route path="games/:gameId" element={<FacilityGamePage />} />
        <Route path="teams" element={<FacilityTeamsPage />} />
        <Route path="teams/:teamId" element={<FacilityRosterPage />} />
        <Route path="events" element={<FacilityEventsPage />} />
        <Route path="people" element={<FacilityPeoplePage />} />
      </Route>
      <Route path="/staff" element={<RoleRoute role="staff"><StaffLayout /></RoleRoute>}>
        <Route index element={<StaffHomePage />} />
        <Route path="teams/:teamId" element={<StaffTeamPage />} />
        <Route path="tournaments/:tournamentId" element={<StaffTournamentPage />} />
        <Route path="events/:eventId" element={<StaffEventPage />} />
      </Route>
      <Route path="/command" element={<InternalRoute><CommandLayout /></InternalRoute>}>
        <Route index element={<ProductionQueuePage />} />
        <Route path="new" element={<NewJobPage />} />
        <Route path="jobs/:jobId" element={<JobDetailPage />} />
        <Route path="feeds/:feedId" element={<FeedViewerPage />} />
        <Route path="jobs/:jobId/radar" element={<RadarQueuePage />} />
        <Route path="jobs/:jobId/running" element={<RunningQueuePage />} />
        <Route path="jobs/:jobId/scorebook" element={<ScorebookPage />} />
        <Route path="jobs/:jobId/review" element={<ReviewPage />} />
        <Route path="bulk" element={<BulkJobsPage />} />
        <Route path="ops" element={<OpsPage />} />
        <Route path="intake" element={<IntakeQueuePage />} />
        <Route path="intake/deletions" element={<IntakeDeletionsPage />} />
        <Route path="intake/deletions/:requestId" element={<IntakeDeletionRequestPage />} />
        <Route path="intake/:id" element={<IntakeRecordPage />} />
        <Route path="facilities" element={<FacilitiesListPage />} />
        <Route path="facilities/:facilityId" element={<FacilityAdminPage />} />
        <Route path="tournament-orders" element={<TournamentOrdersPage />} />
        <Route path="events" element={<EventsListPage />} />
        <Route path="events/:eventId" element={<EventPage />} />
        <Route path="giveaway" element={<InternalRoute roles={['admin', 'fulfillment']}><GiveawayAdminPage /></InternalRoute>} />
        <Route path="team" element={<InternalRoute roles={['admin']}><TeamPage /></InternalRoute>} />
      </Route>
      <Route path="/admin" element={<RoleRoute role="admin"><AdminLayout /></RoleRoute>}>
        <Route index element={<AdminPlayersPage />} />
        <Route path="players/:playerId" element={<AdminPlayerEditorPage />} />
        <Route path="teams" element={<AdminTeamsPage />} />
        <Route path="teams/:teamId" element={<AdminTeamEditorPage />} />
        <Route path="seasons" element={<AdminSeasonsPage />} />
        <Route path="tournaments" element={<AdminTournamentsPage />} />
        <Route path="tournaments/:tournamentId" element={<AdminTournamentEditorPage />} />
        <Route path="imports" element={<AdminImportsPage />} />
      </Route>
    </Routes>
  );
}

function App() {
  return <BrowserRouter><AuthProvider><AppRoutes /></AuthProvider></BrowserRouter>;
}

export default App;
