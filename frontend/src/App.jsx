import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { ToastProvider } from "./components/ToastProvider";
import { ClientsPage } from "./pages/ClientsPage";
import { ClientDetailPage } from "./pages/ClientDetailPage";
import { CreateReportPage } from "./pages/CreateReportPage";
import { ReportDetailPage } from "./pages/ReportDetailPage";
import { ClientReportPreviewPage } from "./pages/ClientReportPreviewPage";

function App() {
  return (
    <ToastProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Navigate to="/clients" replace />} />
          <Route path="/clients" element={<ClientsPage />} />
          <Route path="/clients/:clientId" element={<ClientDetailPage />} />
          <Route
            path="/clients/:clientId/reports/new"
            element={<CreateReportPage />}
          />
          <Route
            path="/clients/:clientId/reports/:reportId"
            element={<ReportDetailPage />}
          />
          <Route
            path="/client-reports/:token"
            element={<ClientReportPreviewPage />}
          />
          <Route path="*" element={<Navigate to="/clients" replace />} />
        </Routes>
      </BrowserRouter>
    </ToastProvider>
  );
}

export default App;
