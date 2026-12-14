import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { EventCategory } from '../types';
import { Search, X, ChevronDown, ChevronLeft, ChevronRight, SlidersHorizontal, RefreshCw } from 'lucide-react';
import { EventCard } from '../components/events/EventCard';
import { StencilHeadline } from '../components/home/StencilHeadline';
import { TapeRibbons } from '../components/home/TapeRibbons';

interface FilterTab {
  id: string;
  label: string;
  type: 'all' | 'time' | 'category';
  timeValue?: string;
  categoryValue?: EventCategory;
}

const FILTER_TABS: FilterTab[] = [
  { id: 'all', label: 'All', type: 'all' },
  { id: 'today', label: 'Today', type: 'time', timeValue: 'today' },
  { id: 'this_weekend', label: 'This Weekend', type: 'time', timeValue: 'this_weekend' },
  { id: 'this_month', label: 'This Month', type: 'time', timeValue: 'this_month' },
  { id: 'music', label: 'Concerts & Music', type: 'category', categoryValue: 'MUSIC' },
  { id: 'festivals', label: 'Festivals', type: 'category', categoryValue: 'FESTIVAL' },
  { id: 'nightlife', label: 'Nightlife', type: 'category', categoryValue: 'NIGHTLIFE' },
  { id: 'food_drink', label: 'Food & Drink', type: 'category', categoryValue: 'FOOD_DRINK' },
  { id: 'arts_culture', label: 'Arts & Culture', type: 'category', categoryValue: 'ARTS_CULTURE' },
  { id: 'tech', label: 'Tech & Summits', type: 'category', categoryValue: 'TECH' },
];

export const DiscoverPage: React.FC = () => {
  const location = useLocation();
  const isLanding = location.pathname === '/';
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    document.body.classList?.add('theme-editorial-body');
    return () => {
      document.body.classList?.remove('theme-editorial-body');
    };
  }, []);

  const initialSearch = searchParams.get('search') || '';
  const initialCategory = (searchParams.get('category') as EventCategory) || undefined;
  const initialCity = searchParams.get('city') || '';
  const initialTimeFilter = searchParams.get('time') || 'upcoming';
  const initialSortBy = searchParams.get('sort') || 'date_asc';
  const initialPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1);

  const [searchTerm, setSearchTerm] = useState(initialSearch);
  const [selectedCategory, setSelectedCategory] = useState<EventCategory | undefined>(initialCategory);
  const [selectedCity, setSelectedCity] = useState<string>(initialCity);
  const [timeFilter, setTimeFilter] = useState<string>(initialTimeFilter);
  const [sortBy, setSortBy] = useState<string>(initialSortBy);
  const [currentPage, setCurrentPage] = useState<number>(initialPage);

  const CARDS_PER_PAGE = 12;
  const lastSyncedQueryRef = useRef<string>(searchParams.toString());

  useEffect(() => {
    const currentUrlQuery = searchParams.toString();
    if (currentUrlQuery !== lastSyncedQueryRef.current) {
      lastSyncedQueryRef.current = currentUrlQuery;
      setSearchTerm(searchParams.get('search') || '');
      setSelectedCategory((searchParams.get('category') as EventCategory) || undefined);
      setSelectedCity(searchParams.get('city') || '');
      setTimeFilter(searchParams.get('time') || 'upcoming');
      setSortBy(searchParams.get('sort') || 'date_asc');
      setCurrentPage(Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1));
      return;
    }

    const params = new URLSearchParams();
    if (searchTerm.trim()) params.set('search', searchTerm.trim());
    if (selectedCategory) params.set('category', selectedCategory);
    if (selectedCity) params.set('city', selectedCity);
    if (timeFilter && timeFilter !== 'upcoming') params.set('time', timeFilter);
    if (sortBy && sortBy !== 'date_asc') params.set('sort', sortBy);
    if (currentPage > 1) params.set('page', currentPage.toString());

    const nextQuery = params.toString();
    if (nextQuery !== currentUrlQuery) {
      lastSyncedQueryRef.current = nextQuery;
      setSearchParams(params, { replace: true });
    }
  }, [searchParams, searchTerm, selectedCategory, selectedCity, timeFilter, sortBy, currentPage, setSearchParams]);

  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ['events-discover', searchTerm, selectedCategory, selectedCity, timeFilter, sortBy, currentPage],
    queryFn: () =>
      api.events.list({
        search: searchTerm.trim() || undefined,
        category: selectedCategory,
        city: selectedCity || undefined,
        timeFilter,
        sortBy,
        page: currentPage,
        limit: CARDS_PER_PAGE,
      }),
  });

  const { data: citiesData } = useQuery({
    queryKey: ['cities'],
    queryFn: () => api.events.cities(),
  });

  const availableDestinations = useMemo(() => {
    const rawCities = citiesData?.cities;
    if (!Array.isArray(rawCities)) return [];
    const seen = new Set<string>();
    const destinations: string[] = [];
    for (const rawCity of rawCities) {
      const trimmed = typeof rawCity === 'string' ? rawCity.trim() : '';
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      destinations.push(trimmed);
    }
    return destinations;
  }, [citiesData]);

  const handleSearchChange = (term: string) => {
    setSearchTerm(term);
    setCurrentPage(1);
  };

  const handleCityChange = (city: string) => {
    setSelectedCity(city);
    setCurrentPage(1);
  };

  const handleSortChange = (sort: string) => {
    setSortBy(sort);
    setCurrentPage(1);
  };

  const clearFilters = () => {
    setSearchTerm('');
    setSelectedCategory(undefined);
    setSelectedCity('');
    setTimeFilter('upcoming');
    setSortBy('date_asc');
    setCurrentPage(1);
  };

  const hasActiveFilters = Boolean(
    searchTerm ||
      selectedCategory ||
      selectedCity ||
      (timeFilter && timeFilter !== 'upcoming') ||
      (sortBy && sortBy !== 'date_asc')
  );

  const events = data?.events || [];
  const pagination = data?.pagination;
  const totalPages = pagination?.totalPages || 1;
  const totalEvents = pagination?.total ?? events.length;

  const getActiveTabId = () => {
    if (selectedCategory) {
      const match = FILTER_TABS.find((t) => t.categoryValue === selectedCategory);
      if (match) return match.id;
    }
    if (timeFilter && timeFilter !== 'upcoming' && timeFilter !== 'all') {
      const match = FILTER_TABS.find((t) => t.timeValue === timeFilter);
      if (match) return match.id;
    }
    return 'all';
  };

  const activeTabId = getActiveTabId();

  const handleTabClick = (tab: FilterTab) => {
    setCurrentPage(1);
    if (tab.type === 'all') {
      setSelectedCategory(undefined);
      setTimeFilter('upcoming');
    } else if (tab.type === 'time') {
      setSelectedCategory(undefined);
      setTimeFilter(tab.timeValue || 'upcoming');
    } else if (tab.type === 'category') {
      setSelectedCategory(tab.categoryValue);
      setTimeFilter('upcoming');
    }
  };

  return (
    <div className="relative min-h-screen bg-[#FAF8F5] text-stone-900 overflow-x-hidden pb-8 selection:bg-stone-900 selection:text-white">
      <div className="absolute inset-0 pointer-events-none overflow-hidden select-none" aria-hidden="true">
        <svg
          className="absolute -top-10 -left-10 w-80 sm:w-96 h-80 sm:h-96 opacity-35 text-[#D8D2C5]"
          viewBox="0 0 400 400"
          fill="none"
          stroke="currentColor"
          strokeWidth="1"
        >
          <path d="M-50,100 C80,80 120,220 280,180 C360,160 420,240 450,300" />
          <path d="M-50,130 C90,110 140,240 300,200 C380,180 430,260 460,330" />
          <path d="M-50,160 C100,140 160,260 320,220 C400,200 440,280 470,360" />
          <path d="M-50,190 C110,170 180,280 340,240 C420,220 450,300 480,390" />
          <path d="M-50,220 C120,200 200,300 360,260 C440,240 460,320 490,420" />
        </svg>

        <svg
          className="absolute -top-6 -right-10 w-72 sm:w-88 h-72 sm:h-88 opacity-30 text-[#D8D2C5]"
          viewBox="0 0 350 350"
          fill="none"
          stroke="currentColor"
          strokeWidth="0.8"
        >
          <path d="M100,-20 C140,90 220,120 370,160" />
          <path d="M70,-20 C120,110 200,150 370,200" />
          <path d="M40,-20 C100,130 180,180 370,240" />
          <path d="M10,-20 C80,150 160,210 370,280" />
        </svg>

        <div className="absolute top-12 left-6 sm:left-14 grid grid-cols-4 gap-2 opacity-40 text-stone-400 font-mono text-[9px]">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i}>+</span>
          ))}
        </div>

        <div className="absolute top-16 right-8 sm:right-20 grid grid-cols-4 gap-2.5 opacity-35 text-stone-400 font-mono text-[9px]">
          {Array.from({ length: 16 }).map((_, i) => (
            <span key={i}>+</span>
          ))}
        </div>
      </div>

      <section
        className={`relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 text-center space-y-3 ${
          isLanding ? 'pt-20 sm:pt-24 lg:pt-28' : 'pt-8 sm:pt-12'
        }`}
      >
        <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-[#EFECE5]/80 border border-[#DDD7CB]/70 text-[#7A7165] text-[10px] sm:text-[11px] font-mono uppercase tracking-[0.22em] font-bold shadow-xs">
          <span className="w-1.5 h-1.5 rounded-full bg-[#96846D]" />
          <span>CURATED EVENTS &amp; EXPERIENCES</span>
        </div>

        <StencilHeadline subtitle="FIND SOMETHING WORTH SHOWING UP FOR" />
      </section>

      <div className="relative z-10 max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8 sm:pt-10 space-y-7">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-1">
          <div className="relative inline-block self-start">
            <select
              value={selectedCity}
              onChange={(e) => handleCityChange(e.target.value)}
              className="appearance-none font-sans text-sm sm:text-base font-semibold text-stone-900 dark:text-[#F3F1EC] bg-white dark:bg-[#15171E] border border-stone-300 dark:border-[#3A4154] rounded-lg pl-4 pr-10 py-2 sm:py-2.5 shadow-2xs hover:border-stone-900 dark:hover:border-[#7C8499] focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors cursor-pointer"
              aria-label="Filter events by city"
            >
              <option value="">All Destinations</option>
              {availableDestinations.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
            <ChevronDown className="absolute right-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-500 dark:text-[#9B958C] pointer-events-none" />
          </div>

          <div className="flex items-center gap-3 w-full lg:w-auto">
            <div className="relative flex-1 lg:w-64">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-stone-400 dark:text-[#9B958C]" />
              <input
                type="text"
                placeholder="Search events, venues..."
                value={searchTerm}
                onChange={(e) => handleSearchChange(e.target.value)}
                className="w-full pl-9 pr-8 py-2 rounded-lg bg-white dark:bg-[#12141A] border border-stone-300 dark:border-[#3A4154] text-stone-900 dark:text-[#F3F1EC] placeholder-stone-400 text-xs font-mono focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] transition-colors shadow-2xs"
              />
              {searchTerm && (
                <button
                  onClick={() => handleSearchChange('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700 dark:text-[#9B958C] dark:hover:text-[#F3F1EC]"
                  aria-label="Clear search input"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <select
              value={sortBy}
              onChange={(e) => handleSortChange(e.target.value)}
              className="px-3 py-2 rounded-lg bg-white dark:bg-[#15171E] border border-stone-300 dark:border-[#3A4154] text-stone-800 dark:text-[#F3F1EC] text-xs font-mono hover:border-stone-900 dark:hover:border-[#7C8499] focus:outline-none focus:border-stone-900 dark:focus:border-[#7C8499] cursor-pointer shadow-2xs shrink-0 transition-colors"
              aria-label="Sort events"
            >
              <option value="date_asc">Soonest</option>
              <option value="date_desc">Latest</option>
              <option value="price_asc">Price: Low to High</option>
              <option value="price_desc">Price: High to Low</option>
            </select>
          </div>
        </div>

        <div className="border-b border-stone-200/90 dark:border-[#2A2F3D]">
          <div className="flex items-center gap-6 sm:gap-8 overflow-x-auto scrollbar-none pb-0 text-sm">
            {FILTER_TABS.map((tab) => {
              const isActive = activeTabId === tab.id;
              return (
                <button
                  key={tab.id}
                  onClick={() => handleTabClick(tab)}
                  className={`whitespace-nowrap pb-3.5 transition-all relative font-sans text-xs sm:text-sm ${
                    isActive
                      ? 'text-stone-900 dark:text-[#F3F1EC] font-bold'
                      : 'text-stone-500 hover:text-stone-900 dark:text-[#9B958C] dark:hover:text-[#F3F1EC] font-medium'
                  }`}
                >
                  {tab.label}
                  {isActive && (
                    <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-stone-900 dark:bg-[#F3F1EC] rounded-full" />
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {hasActiveFilters && (
          <div className="flex items-center justify-between text-xs font-mono text-stone-600 dark:text-[#CBC6BC] pt-1">
            <span>
              Showing filtered results{data ? ` (${totalEvents} experience${totalEvents === 1 ? '' : 's'})` : ''}
            </span>
            <button
              onClick={clearFilters}
              className="text-stone-900 dark:text-[#F3F1EC] underline hover:text-black dark:hover:text-white font-bold uppercase tracking-wider text-[11px]"
            >
              Reset Filters
            </button>
          </div>
        )}

        {isLoading && (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-6 pt-2">
            {[1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
              <div key={i} className="animate-pulse space-y-3 bg-white p-3 rounded-lg border border-stone-200">
                <div className="aspect-[4/5] bg-stone-200 rounded-md" />
                <div className="w-11 h-12 bg-stone-200 rounded-sm" />
                <div className="h-4 w-3/4 bg-stone-200 rounded" />
                <div className="h-3 w-1/2 bg-stone-200 rounded" />
                <div className="h-8 w-full bg-stone-200 rounded mt-2" />
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="p-8 rounded-lg bg-white border border-stone-300 text-center space-y-3 max-w-md mx-auto my-12 shadow-xs">
            <p className="text-stone-900 font-bold text-sm">Unable to load event catalogue</p>
            <p className="text-xs text-stone-500">{(error as Error).message}</p>
            <button
              onClick={() => refetch()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-md bg-stone-900 text-white text-xs font-mono uppercase tracking-wider font-semibold hover:bg-black transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Retry</span>
            </button>
          </div>
        )}

        {!isLoading && !error && (
          <div>
            {events.length === 0 ? (
              <div className="p-12 rounded-lg bg-white border border-stone-200 text-center space-y-3 my-8 max-w-md mx-auto shadow-xs">
                <div className="w-10 h-10 rounded-full bg-stone-100 flex items-center justify-center mx-auto text-stone-500 mb-2">
                  <SlidersHorizontal className="w-5 h-5" />
                </div>
                <h3 className="text-base font-bold text-stone-900">No events found</h3>
                <p className="text-stone-500 text-xs">
                  No experiences matched your current destination or filter parameters.
                </p>
                <button
                  onClick={clearFilters}
                  className="mt-2 px-4 py-2 rounded-md bg-stone-900 text-white text-xs font-mono uppercase tracking-wider font-semibold hover:bg-black transition-colors"
                >
                  Reset all filters
                </button>
              </div>
            ) : (
              <div className="space-y-8">
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-5 sm:gap-6">
                  {events.map((event) => (
                    <EventCard key={event.id} event={event} aspectRatio="4/5" />
                  ))}
                </div>

                <div className="flex flex-col sm:flex-row items-center justify-between gap-4 pt-6 border-t border-stone-200/90">
                  <div className="flex items-center gap-2 text-xs font-mono text-stone-500">
                    <span>
                      Page <span className="font-bold text-stone-900">{currentPage}</span> of{' '}
                      <span className="font-bold text-stone-900">{totalPages}</span>
                    </span>
                    <span className="text-stone-300">•</span>
                    <span>
                      {totalEvents} {totalEvents === 1 ? 'event' : 'events'} total
                    </span>
                  </div>

                  {totalPages > 1 && (
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          const nextP = Math.max(1, currentPage - 1);
                          setCurrentPage(nextP);
                          window.scrollTo({ top: 0, behavior: 'smooth' });
                        }}
                        disabled={currentPage <= 1 || isLoading}
                        className="w-9 h-9 rounded-full border border-stone-300 dark:border-[#3A4154] flex items-center justify-center text-stone-700 dark:text-[#CBC6BC] hover:border-stone-900 dark:hover:border-[#7C8499] hover:text-black dark:hover:text-[#F3F1EC] hover:bg-stone-100/70 dark:hover:bg-[#1F232D] disabled:opacity-30 disabled:pointer-events-none transition-colors shadow-2xs"
                        aria-label="Previous page"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>

                      <div className="flex items-center gap-1.5 px-1">
                        {Array.from({ length: totalPages }).map((_, idx) => {
                          const pageNum = idx + 1;
                          return (
                            <button
                              key={pageNum}
                              onClick={() => {
                                setCurrentPage(pageNum);
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }}
                              disabled={isLoading}
                              className={`w-7 h-7 rounded-full text-xs font-mono font-semibold transition-all flex items-center justify-center ${
                                currentPage === pageNum
                                  ? 'bg-stone-900 dark:bg-[#F3F1EC] text-white dark:text-[#121318] shadow-xs'
                                  : 'text-stone-600 dark:text-[#CBC6BC] hover:bg-stone-200/80 dark:hover:bg-[#282D3B] hover:text-stone-900 dark:hover:text-[#F3F1EC]'
                              }`}
                              aria-label={`Go to page ${pageNum}`}
                            >
                              {pageNum}
                            </button>
                          );
                        })}
                      </div>

                      <button
                        onClick={() => {
                          const nextP = Math.min(totalPages, currentPage + 1);
                          setCurrentPage(nextP);
                          window.scrollTo({ top: 0, behavior: 'smooth' });
                        }}
                        disabled={currentPage >= totalPages || isLoading}
                        className="w-9 h-9 rounded-full border border-stone-300 dark:border-[#3A4154] flex items-center justify-center text-stone-700 dark:text-[#CBC6BC] hover:border-stone-900 dark:hover:border-[#7C8499] hover:text-black dark:hover:text-[#F3F1EC] hover:bg-stone-100/70 dark:hover:bg-[#1F232D] disabled:opacity-30 disabled:pointer-events-none transition-colors shadow-2xs"
                        aria-label="Next page"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <TapeRibbons className="relative z-10 mt-10 sm:mt-14" />
    </div>
  );
};

