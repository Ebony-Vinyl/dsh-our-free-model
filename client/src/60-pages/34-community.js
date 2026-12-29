    function CommunityPage({ t }) {
      const [copied, setCopied] = useState(null)
      const qr = useMemo(() => communityQr(communityEncoder), [])
      const external = { target: '_blank', rel: 'noopener noreferrer' }
      return h('div', { className: 'ofm_page' },
        h(PageHero, { title: t('community.title') }),
        h('section', { className: 'ofm_panel ofm_community' },
          h('div', { className: 'ofm_community_info' },
            h('span', { className: 'ofm_note' }, t('community.group')),
            h('strong', null, COMMUNITY.name),
            h('div', { className: 'ofm_row' },
              h('code', null, COMMUNITY.number),
              h(Button, { onClick: () => copy(COMMUNITY.number, setCopied) }, t('community.copy'))),
            h('span', { role: 'status' }, copied === null ? '' : copied ? t('community.copied') : t('community.manual')),
            h('a', { ...external, href: COMMUNITY.join, className: 'ofm_btn primary' }, t('community.open')),
            h('span', { className: 'ofm_note' }, t('community.hint')),
            !/^zh/i.test(t.locale) && h('a', { ...external, href: COMMUNITY.discussions }, 'GitHub Discussions')),
          h('figure', null,
            h('svg', { width: 185, height: 185, viewBox: `0 0 ${qr.size} ${qr.size}`, shapeRendering: 'crispEdges', role: 'img', 'aria-label': t('community.scan') },
              h('rect', { width: qr.size, height: qr.size, fill: '#fff' }),
              h('path', { d: qr.path, fill: '#000' })),
            h('figcaption', { className: 'ofm_note' }, t('community.scan')))))
    }
