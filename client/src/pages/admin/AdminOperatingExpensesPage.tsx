import React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { AdminPageHeader } from '../../components/admin/AdminUi';
import { AdminOperatingExpensesSection } from '../../components/admin/AdminOperatingExpensesSection';

export const AdminOperatingExpensesPage: React.FC = () => {
  const queryClient = useQueryClient();

  const handleRefresh = () => {
    void queryClient.invalidateQueries({
      queryKey: ['admin', 'finance', 'operating-expenses'],
    });
  };

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Operating Expenses"
        subtitle="Manual USD tracker for Outside.vip business expenses and recurring subscriptions (e.g., Render, Resend, domains, software)."
        actions={
          <button
            type="button"
            onClick={handleRefresh}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-xs font-semibold hover:bg-stone-50 dark:hover:bg-[#1F232D]"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Refresh</span>
          </button>
        }
      />

      <AdminOperatingExpensesSection />
    </div>
  );
};
