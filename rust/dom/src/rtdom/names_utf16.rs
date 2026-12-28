//! Native unit-backed element names and namespace metadata.
use super::{DomString, ElementNamespace, Handle, Namespace, NewNode, NodeType, Tree};
impl Tree {
    pub(crate) fn same_element_type(&self, first: Handle, second: Handle) -> bool {
        if self.namespace(first) != self.namespace(second) {
            return false;
        }
        if self.namespace(first) == Namespace::Other
            && self.namespace_uri_utf16(first) != self.namespace_uri_utf16(second)
        {
            return false;
        }
        match (
            self.local_name_scalar(first),
            self.local_name_scalar(second),
        ) {
            (Some(first), Some(second)) => first == second,
            (None, None) => self.local_name_utf16(first) == self.local_name_utf16(second),
            _ => false,
        }
    }

    pub(crate) fn local_name_scalar(&self, node: Handle) -> Option<&str> {
        if self.is_new(node) {
            if let NewNode::Element { name, .. } = self.new_ref(node) {
                return name.unpaired_units().is_none().then(|| name.as_str());
            }
        }
        self.local_name(node)
    }
    pub(crate) fn has_non_scalar_attributes(&self) -> bool {
        !self.attribute_units.is_empty()
    }

    pub(crate) fn attribute_is_scalar(&self, node: Handle, name: &str) -> bool {
        !self
            .attribute_units
            .keys()
            .any(|(owner, namespace, local)| *owner == node && namespace.is_none() && local == name)
    }

    pub fn create_element_units(&mut self, tag: &[u16]) -> Handle {
        let tag: Vec<_> = tag
            .iter()
            .map(|&unit| {
                if (65..=90).contains(&unit) {
                    unit + 32
                } else {
                    unit
                }
            })
            .collect();
        self.create_element_ns_units(&tag, Namespace::Html)
    }
    pub fn create_element_ns_units(&mut self, tag: &[u16], namespace: Namespace) -> Handle {
        let node = self.push_node(NewNode::Element {
            name: DomString::from_units(tag),
            ns: namespace,
        });
        self.children_ov.insert(node, super::ChildList::new());
        self.attrs_ov.insert(node, super::AttrList::new());
        self.bump_unscoped();
        node
    }
    pub fn create_element_namespace_units(
        &mut self,
        namespace: Option<&[u16]>,
        qualified: &[u16],
    ) -> Handle {
        let namespace = namespace
            .filter(|units| !units.is_empty())
            .map(DomString::from_units);
        let separator = qualified.iter().position(|&unit| unit == 58);
        let (prefix, local) = separator.map_or((None, qualified), |index| {
            (Some(&qualified[..index]), &qualified[index + 1..])
        });
        let kind = match namespace.as_ref().map(DomString::as_str) {
            Some(nwsapi_has::engine_constants::HTML_NS) => Namespace::Html,
            Some(nwsapi_has::engine_constants::SVG_NS) => Namespace::Svg,
            Some(nwsapi_has::engine_constants::MATHML_NS) => Namespace::MathMl,
            _ => Namespace::Other,
        };
        let node = self.create_element_ns_units(local, kind);
        self.element_namespaces.insert(
            node,
            ElementNamespace {
                uri: namespace,
                prefix: prefix.map(DomString::from_units),
                qualified_name: DomString::from_units(qualified),
            },
        );
        node
    }
    #[must_use]
    pub fn local_name_utf16(&self, node: Handle) -> Option<Vec<u16>> {
        if let Some(data) = self.attribute_data_units(node) {
            return Some(data.local_name);
        }
        if self.node_type(node) == NodeType::Element && self.is_new(node) {
            if let NewNode::Element { name, .. } = self.new_ref(node) {
                return Some(name.units());
            }
        }
        self.local_name(node)
            .map(|name| name.encode_utf16().collect())
    }
    #[must_use]
    pub fn qualified_name_utf16(&self, node: Handle) -> Option<Vec<u16>> {
        if let Some(data) = self.attribute_data_units(node) {
            return Some(data.qualified_name);
        }
        self.element_namespaces
            .get(&node)
            .map(|metadata| metadata.qualified_name.units())
            .or_else(|| self.local_name_utf16(node))
    }
    #[must_use]
    pub fn namespace_uri_utf16(&self, node: Handle) -> Option<Vec<u16>> {
        if let Some(data) = self.attribute_data_units(node) {
            return data.namespace;
        }
        if let Some(metadata) = self.element_namespaces.get(&node) {
            return metadata.uri.as_ref().map(DomString::units);
        }
        self.namespace_uri(node)
            .map(|uri| uri.encode_utf16().collect())
    }
    #[must_use]
    pub fn prefix_utf16(&self, node: Handle) -> Option<Vec<u16>> {
        if let Some(data) = self.attribute_data_units(node) {
            return data.prefix;
        }
        // `prefix()` reads exactly these two sources: everything else has no prefix.
        self.element_namespaces
            .get(&node)
            .and_then(|metadata| metadata.prefix.as_ref().map(DomString::units))
    }
    #[must_use]
    pub fn tag_name_utf16(&self, node: Handle) -> Option<Vec<u16>> {
        let mut name = self.qualified_name_utf16(node)?;
        if self.namespace(node) == Namespace::Html {
            for unit in &mut name {
                if (97..=122).contains(unit) {
                    *unit -= 32;
                }
            }
        }
        Some(name)
    }
    /// Exact native name comparison for scalar selector identifiers; lone units
    /// remain distinct from the replacement character produced by CSS parsing.
    #[must_use]
    pub fn local_name_is(&self, node: Handle, name: &str) -> bool {
        if self.node_type(node) == NodeType::Element && self.is_new(node) {
            if let NewNode::Element { name: actual, .. } = self.new_ref(node) {
                return actual == name;
            }
        }
        self.local_name(node) == Some(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_utf16_methods_roundtrip_and_non_element_return_none() {
        let mut tree = Tree::parse_with_source_positions("<div id='a'></div>");
        let lone_tag: &[u16] = &[0x0078, 0xd800];
        let el1 = tree.create_element_units(lone_tag);
        assert_eq!(tree.local_name_utf16(el1).as_deref(), Some(lone_tag));
        assert_eq!(tree.qualified_name_utf16(el1).as_deref(), Some(lone_tag));
        assert_eq!(
            tree.tag_name_utf16(el1).as_deref(),
            Some(&[0x0058, 0xd800][..])
        );
        assert_eq!(tree.prefix_utf16(el1), None);
        assert!(!tree.local_name_is(el1, "x\u{FFFD}"));

        let svg_tag: &[u16] = &[0x0073, 0x0076, 0x0067];
        let el2 = tree.create_element_ns_units(svg_tag, Namespace::Svg);
        assert_eq!(tree.local_name_utf16(el2).as_deref(), Some(svg_tag));
        assert!(tree.namespace_uri_utf16(el2).is_some());
        assert!(tree.local_name_is(el2, "svg"));

        let qname: &[u16] = &[0x0070, 0x003a, 0x0065];
        let ns: &[u16] = &[0x0075, 0x0072, 0x006e];
        let el3 = tree.create_element_namespace_units(Some(ns), qname);
        assert_eq!(tree.prefix_utf16(el3), Some(vec![0x0070]));
        assert_eq!(tree.local_name_utf16(el3), Some(vec![0x0065]));
        assert_eq!(tree.qualified_name_utf16(el3), Some(qname.to_vec()));
        assert_eq!(tree.namespace_uri_utf16(el3), Some(ns.to_vec()));
        assert_eq!(tree.tag_name_utf16(el3), Some(qname.to_vec()));

        let txt = tree.create_text_node("hi");
        assert_eq!(tree.local_name_utf16(txt), None);
        assert_eq!(tree.qualified_name_utf16(txt), None);
        assert_eq!(tree.namespace_uri_utf16(txt), None);
        assert_eq!(tree.prefix_utf16(txt), None);
        assert_eq!(tree.tag_name_utf16(txt), None);
        assert!(!tree.local_name_is(txt, "hi"));
    }
}
