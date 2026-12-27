'use strict';
'require baseclass';
'require ui';

/*
 * motorola-mesh: menu for the "MH7601" theme (replaces menu-bootstrap.js, LuCI 22.03, Apache-2.0; same behavior except:)
 *   standard LuCI categories (STD) are not in the bar but in a single "Advanced" item with a submenu: category -> pages
 *     (PC: hover; phone/touch: tapping a category opens its pages);
 *     categories are visible only when mh7601.ui.advanced = 1 (menu.d/zz-mh7601-ui.json), otherwise there is no "Advanced";
 *   on a standard page, tabs of its category under the menu (second level), then as in Bootstrap.
 */

var STD = [ 'status', 'system', 'services', 'network', 'vpn' ];

return baseclass.extend({
	__init__: function() {
		ui.menu.load().then(L.bind(this.render, this));
	},

	render: function(tree) {
		var dp = L.env.dispatchpath, node = tree, url = '', i;

		this.renderModeMenu(tree);

		if (dp.length >= 2 && STD.indexOf(dp[1]) >= 0) {
			/* standard page: tabs of the category (dp[2]) and deeper */
			node = tree.children[dp[0]] && tree.children[dp[0]].children[dp[1]];
			if (node)
				this.renderTabMenu(node, dp[0] + '/' + dp[1], 2);
		}
		else if (dp.length >= 3) {
			for (i = 0; i < 3 && node; i++) {
				node = node.children[dp[i]];
				url = url + (url ? '/' : '') + dp[i];
			}
			if (node)
				this.renderTabMenu(node, url, 3);
		}

		document.addEventListener('poll-start', this.handleBodyMargin);
		document.addEventListener('poll-stop', this.handleBodyMargin);
		document.addEventListener('uci-new-changes', this.handleBodyMargin);
		document.addEventListener('uci-clear-changes', this.handleBodyMargin);
		window.addEventListener('resize', this.handleBodyMargin);
		this.handleBodyMargin();
	},

	/* tabs of tree's children; active = dp[depth], recursion into the next level */
	renderTabMenu: function(tree, url, depth) {
		var container = document.querySelector('#tabmenu'),
		    ul = E('ul', { 'class': 'tabs' }),
		    children = ui.menu.getChildren(tree),
		    activeNode = null;

		for (var i = 0; i < children.length; i++) {
			var isActive = (L.env.dispatchpath[depth] == children[i].name);

			ul.appendChild(E('li', { 'class': 'tabmenu-item-%s %s'.format(children[i].name, isActive ? ' active' : '') }, [
				E('a', { 'href': L.url(url, children[i].name) }, [ _(children[i].title) ])
			]));

			if (isActive)
				activeNode = children[i];
		}

		if (ul.children.length == 0)
			return E([]);

		container.appendChild(ul);
		container.style.display = '';

		if (activeNode)
			this.renderTabMenu(activeNode, url + '/' + activeNode.name, depth + 1);

		return ul;
	},

	/* category submenu: its pages (second level) */
	renderSubMenu: function(cat, url) {
		var ul = E('ul', { 'class': 'mh-sub' }), pages = ui.menu.getChildren(cat);

		for (var i = 0; i < pages.length; i++)
			ul.appendChild(E('li', {}, [ E('a', { 'href': L.url(url, pages[i].name) }, [ _(pages[i].title) ]) ]));

		return ul;
	},

	renderAdvanced: function(cats, url) {
		var ul = E('ul', { 'class': 'dropdown-menu' }), self = this;

		cats.forEach(function(cat) {
			var curl = url + '/' + cat.name,
			    li = E('li', { 'class': 'mh-cat' + (L.env.dispatchpath[1] == cat.name ? ' active' : '') }),
			    a = E('a', { 'href': '#', 'class': 'mh-cat-link' }, [ _(cat.title) ]);

			a.addEventListener('click', function(ev) {
				ev.preventDefault();
				ev.stopPropagation();
				var open = li.classList.contains('open');
				ul.querySelectorAll('.mh-cat.open').forEach(function(o) { o.classList.remove('open'); });
				if (!open) li.classList.add('open');
			});

			li.appendChild(a);
			li.appendChild(self.renderSubMenu(cat, curl));
			ul.appendChild(li);
		});

		return E('li', { 'class': 'dropdown mh-advanced' + (STD.indexOf(L.env.dispatchpath[1]) >= 0 ? ' active' : '') }, [
			E('a', { 'class': 'menu', 'href': '#', 'click': function(ev) {
				ev.preventDefault();
				ev.currentTarget.parentNode.classList.toggle('open');
			} }, [ _('Advanced') ]),
			ul
		]);
	},

	renderMainMenu: function(tree, url, level) {
		var ul = level ? E('ul', { 'class': 'dropdown-menu' }) : document.querySelector('#topmenu'),
		    children = ui.menu.getChildren(tree),
		    cats = [], advDone = false;

		if (children.length == 0 || level > 1)
			return E([]);

		for (var i = 0; i < children.length; i++) {
			if (!level && STD.indexOf(children[i].name) >= 0) {
				cats.push(children[i]);
				continue;
			}

			/* "Advanced" goes before the first item with order >= 900 (Logout) */
			if (!level && !advDone && cats.length && (children[i].order || 0) >= 900) {
				ul.appendChild(this.renderAdvanced(cats, url));
				advDone = true;
			}

			var submenu = this.renderMainMenu(children[i], url + '/' + children[i].name, (level || 0) + 1),
			    subclass = (!level && submenu.firstElementChild) ? 'dropdown' : null,
			    linkclass = (!level && submenu.firstElementChild) ? 'menu' : null,
			    linkurl = submenu.firstElementChild ? '#' : L.url(url, children[i].name),
			    active = (!level && L.env.dispatchpath[1] == children[i].name) ? ' active' : '';

			ul.appendChild(E('li', { 'class': ((subclass || '') + active) || null }, [
				E('a', { 'class': linkclass, 'href': linkurl }, [ _(children[i].title) ]),
				submenu
			]));
		}

		if (!level && !advDone && cats.length)
			ul.appendChild(this.renderAdvanced(cats, url));

		/* a tap outside the menu closes open "Advanced"/categories */
		if (!level)
			document.addEventListener('click', function(ev) {
				if (!ul.contains(ev.target))
					ul.querySelectorAll('.open').forEach(function(o) { o.classList.remove('open'); });
			});

		ul.style.display = '';

		return ul;
	},

	renderModeMenu: function(tree) {
		var ul = document.querySelector('#modemenu'),
		    children = ui.menu.getChildren(tree);

		for (var i = 0; i < children.length; i++) {
			var isActive = (L.env.requestpath.length ? children[i].name == L.env.requestpath[0] : i == 0);

			ul.appendChild(E('li', { 'class': isActive ? 'active' : null }, [
				E('a', { 'href': L.url(children[i].name) }, [ _(children[i].title) ]),
				' ',
				E('span', { 'class': 'divider' }, [ '|' ])
			]));

			if (isActive)
				this.renderMainMenu(children[i], children[i].name);
		}

		if (ul.children.length > 1)
			ul.style.display = '';
	},

	handleBodyMargin: function(ev) {
		var body = document.querySelector('body'),
		    head = document.querySelector('header');

		body.style.marginTop = head.offsetHeight + 'px';
	}
});
