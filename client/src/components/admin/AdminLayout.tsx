import React, { useState, useEffect } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import {
  Activity,
  BarChart3,
  Building2,
  Calendar,
  LayoutDashboard,
  Menu,
  Receipt,
  ShieldCheck,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';

interface AdminNavItem {
  to: string;
  label: string;
  icon: React.FC<{ className?: string }>;
  end?: boolean;
}

const ADMIN_NAV_ITEMS: AdminNavItem[] = [
  { to: '/admin', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: '/admin/finance', label: 'Financial Reports', icon: BarChart3 },
  { to: '/admin/operating-expenses', label: 'Operating Expenses', icon: Wallet },
  { to: '/admin/organizers', label: 'Organizers', icon: Building2 },
  { to: '/admin/users', label: 'Users', icon: Users },
  { to: '/admin/events', label: 'Events', icon: Calendar },
  { to: '/admin/orders', label: 'Orders & Tickets', icon: Receipt },
  { to: '/admin/activity', label: 'System Activity', icon: Activity },
];

export const AdminLayout: React.FC = () => {
  const { user } = useAuth();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const location = useLocation();

  useEffect(() => {
    setMobileNavOpen(false);
  }, [location.pathname, location.search]);

  // Extra defense-in-depth alongside RequireRole
  if (!user || user.role !== 'ADMIN' || user.emailVerified === false) {
    return null;
  }

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
      isActive
        ? 'bg-stone-900 text-white dark:bg-[#F3F1EC] dark:text-[#121318] font-semibold shadow-xs'
        : 'text-stone-600 dark:text-[#CBC6BC] hover:bg-stone-200/60 dark:hover:bg-[#1F232D] hover:text-stone-900 dark:hover:text-[#F3F1EC]'
    }`;

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-[#FAF8F5] dark:bg-[#0D0E12] text-stone-900 dark:text-[#F3F1EC]">
      {/* Mobile / Tablet Admin Section Bar */}
      <div className="lg:hidden sticky top-16 z-30 border-b border-stone-200 dark:border-[#2A2F3D] bg-[#FAF8F5]/95 dark:bg-[#0D0E12]/95 backdrop-blur-md px-4 py-2.5 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldCheck className="w-4 h-4 text-stone-700 dark:text-[#F3F1EC] shrink-0" />
          <span className="text-xs font-mono uppercase tracking-wider font-semibold truncate">
            Admin Console
          </span>
        </div>
        <button
          type="button"
          onClick={() => setMobileNavOpen((prev) => !prev)}
          aria-expanded={mobileNavOpen}
          aria-label="Toggle admin section navigation"
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-stone-300 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] text-xs font-medium"
        >
          {mobileNavOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
          <span>Sections</span>
        </button>
      </div>

      {mobileNavOpen && (
        <div className="lg:hidden border-b border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] px-4 py-3 space-y-1">
          {ADMIN_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            return (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={navLinkClass}
                onClick={() => setMobileNavOpen(false)}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{item.label}</span>
              </NavLink>
            );
          })}
        </div>
      )}

      <div className="max-w-7xl xl:max-w-[1536px] mx-auto px-4 sm:px-6 lg:px-8 xl:px-10 py-6 lg:py-8 flex flex-col lg:flex-row gap-6 lg:gap-8">
        {/* Desktop Persistent Sidebar */}
        <aside
          aria-label="Admin navigation"
          className="hidden lg:block w-60 shrink-0"
        >
          <div className="sticky top-24 rounded-xl border border-stone-200 dark:border-[#2A2F3D] bg-white dark:bg-[#15171E] p-3 space-y-3">
            <div className="px-3 py-2 border-b border-stone-100 dark:border-[#2A2F3D]">
              <div className="flex items-center gap-2 text-xs font-mono uppercase tracking-wider font-semibold text-stone-900 dark:text-[#F3F1EC]">
                <ShieldCheck className="w-4 h-4 shrink-0" />
                <span>Admin Console</span>
              </div>
              <p className="text-[11px] text-stone-500 dark:text-[#958F86] mt-0.5 truncate">
                {user.email}
              </p>
            </div>

            <nav className="space-y-1" aria-label="Admin sections">
              {ADMIN_NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                return (
                  <NavLink key={item.to} to={item.to} end={item.end} className={navLinkClass}>
                    <Icon className="w-4 h-4 shrink-0" />
                    <span>{item.label}</span>
                  </NavLink>
                );
              })}
            </nav>
          </div>
        </aside>

        {/* Main Content Area */}
        <div className="flex-1 min-w-0">
          <Outlet />
        </div>
      </div>
    </div>
  );
};
