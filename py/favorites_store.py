"""
お気に入り(記録の中から選んだ1問ずつを、独立して保存しておく機能)。

方針:
  ・お気に入りは、元の記録から「独立したコピー」として保存する。
    元の記録を削除・編集しても、お気に入りは変わらず残る。
  ・コピーとは別に「出典」(元の記録のファイル名・表示名・何問目か)も持つ。
  ・グループは記録と同じ「タグ」方式で、1つのお気に入りに複数付けられる。
  ・名前は「元の記録名 #問題番号」。変えたときだけ、お気に入りに"name"を持たせる
    (名前を変えても、出典はそのまま残る)。

このファイルはTkinter(画面表示)に一切依存しない。
エラーは例外としてそのまま呼び出し元に伝える。
"""

import os
import json
import copy
import uuid
from datetime import datetime

import records_store
import problem_metrics


#PATH
#記録(records/)と混ざらないよう、フォルダの外に1ファイルで置く
BASE_DIR=os.path.dirname(os.path.abspath(__file__))
FAVORITES_PATH=os.path.join(BASE_DIR,"favorites.json")

FORMAT_VERSION=1


def _read_all():
    """お気に入りファイルの全体を読む。ファイルが無ければ空の状態を返す。"""
    if not os.path.isfile(FAVORITES_PATH):
        return {"format_version":FORMAT_VERSION,"favorites":[]}
    with open(FAVORITES_PATH,"r",encoding="utf-8") as f:
        data=json.load(f)
    if not isinstance(data.get("favorites"),list):
        data["favorites"]=[]
    return data


def _write_all(data):
    """書き込み途中で失敗しても元のファイルが壊れないよう、一時ファイル経由で保存する。"""
    temp_path=FAVORITES_PATH+".tmp"
    with open(temp_path,"w",encoding="utf-8") as f:
        json.dump(data,f,ensure_ascii=False,indent=2)
    os.replace(temp_path,FAVORITES_PATH)


def display_name(favorite):
    """お気に入りの名前(付けていなければ「元の記録名 #問題番号」)"""
    source=favorite["source"]
    return favorite.get("name") or f"{source.get('record_name','')} #{source.get('problem_number','?')}"


def _build_summary(favorite):
    """お気に入り1件から、一覧表示・検索に使う情報を作る。"""
    item=favorite["item"]
    metrics=problem_metrics.current_metrics(item)
    digit_lengths=metrics.get("digit_lengths") or [0]
    source=favorite["source"]
    config=favorite["config"]

    mode_text=records_store.SUB_LABELS.get(config.get("SUB"),"?")
    conditions=records_store.describe_conditions(config)
    if conditions:
        mode_text+=" "+conditions
    source_text=f"{source['record_name']} の{source['problem_number']}問目"
    #記録の一覧と同じ並び。1問ずつなので、問題数はない
    columns=[f"{min(digit_lengths)}桁",f"{max(digit_lengths)}桁",f"{len(item['terms'])}口","",mode_text]
    if favorite.get("name"):
        columns[-1]+=f" 出典: {source_text}"   #名前を変えると、元の記録が名前から分からなくなるため
    return {
        "favorite_id":favorite["id"],
        "display_name":display_name(favorite),
        "created_at":str(favorite.get("created_at") or ""),
        "columns":columns,
        "summary":" ".join([source_text]+[text for text in columns if text]),   #文字での検索用
        "tags":list(favorite.get("tags",[])),
        #記録の要約と同じ形。お気に入りは1問だけなので、いつも1行
        "rows":[{"digit_min":min(digit_lengths),"digit_max":max(digit_lengths),
                 "unit":len(item["terms"]),"modes":[config.get("SUB")]}],
        "memo_text":item.get("memo",""),
        "played":item.get("playback_time") is not None,
        "carry":metrics.get("carry_borrow_total"),
        "longest_seq":metrics.get("longest_seq"),
        "longest_burst":metrics.get("longest_burst"),
        "crossings":metrics.get("negative_crossings"),
        "relaxed":bool(item.get("relaxed")),
        "favorite":favorite,
    }


def load_favorites():
    """お気に入りの一覧(新しい順)を、一覧表示・検索用の情報にして返す。"""
    summaries=[]
    for favorite in _read_all()["favorites"]:
        try:
            summaries.append(_build_summary(favorite))
        except Exception:
            continue   #壊れた1件だけを飛ばす(記録の一覧と同じ)
    summaries.sort(key=lambda s:s["created_at"],reverse=True)
    return summaries


def find_favorite_id(record_filepath,problem_index):
    """この記録のこの問題が、すでにお気に入りに入っていればそのid、なければNone。
    (★の表示状態の判定や、二重登録の防止に使う)"""
    record_id=os.path.basename(record_filepath)
    problem_number=problem_index+1
    for favorite in _read_all()["favorites"]:
        source=favorite["source"]
        if source.get("record_id")==record_id and source.get("problem_number")==problem_number:
            return favorite["id"]
    return None


def add_favorite(record_filepath,problem_index):
    """記録の中の1問を、独立したコピーとしてお気に入りに追加し、追加したお気に入りのidを返す。
    すでに登録済みなら、二重には追加せず、既存のidを返す。
    失敗した場合は例外がそのまま送出される。"""
    existing_id=find_favorite_id(record_filepath,problem_index)
    if existing_id is not None:
        return existing_id

    record=records_store.load_full_record(record_filepath)
    items=record["items"]
    if not 0<=problem_index<len(items):
        raise IndexError("お気に入りに登録する問題が見つかりません")

    favorite={
        "id":uuid.uuid4().hex[:12],
        "created_at":datetime.now().isoformat(timespec="seconds"),
        "config":copy.deepcopy(records_store.item_config(record,items[problem_index])),
        "item":copy.deepcopy(items[problem_index]),
        "source":{
            "record_id":os.path.basename(record_filepath),
            "record_name":record.get("display_name",""),
            "problem_number":problem_index+1,
        },
        "tags":[],
    }

    data=_read_all()
    data["favorites"].append(favorite)
    _write_all(data)
    return favorite["id"]


def remove_favorite(favorite_id):
    """お気に入りから外す(元の記録には影響しない)。"""
    data=_read_all()
    data["favorites"]=[f for f in data["favorites"] if f["id"]!=favorite_id]
    _write_all(data)


def update_name_and_tags(favorite_id,name,tags):
    """お気に入りの名前とタグを、渡されたもので置き換える。
    名前が空か、元の「記録名 #問題番号」と同じなら、名前を付けていない状態に戻す。"""
    data=_read_all()
    for favorite in data["favorites"]:
        if favorite["id"]==favorite_id:
            favorite.pop("name",None)
            if name.strip() and name.strip()!=display_name(favorite):
                favorite["name"]=name.strip()
            favorite["tags"]=records_store.parse_tags(tags)
            _write_all(data)
            return
    raise KeyError("お気に入りが見つかりません")


def favorite_to_view(favorite):
    """お気に入り1件を、従来の画面(結果ウィンドウ・PDF出力)で表示できる形
    (config, 問題リスト)にして返す。configは1問用(NUM=1)に直してある。"""
    config=dict(favorite["config"])
    config["NUM"]=1
    problem=records_store.item_to_legacy_problem(favorite["item"],config)
    return config,[problem]


#==============================
# 12月11日追加(Web版から使う。Tkinter版でもそのまま動く)
#==============================

def get_favorite(favorite_id):
    """idでお気に入り1件を返す(無ければKeyError)。"""
    for favorite in _read_all()["favorites"]:
        if favorite["id"]==favorite_id:
            return favorite
    raise KeyError("お気に入りが見つかりません")


def restore_favorite(favorite,position):
    """外したお気に入りを、元の並び位置(position)に戻す(「元に戻す」用)。
    すでに同じidがあれば何もしない。"""
    data=_read_all()
    if any(f["id"]==favorite["id"] for f in data["favorites"]):
        return
    data["favorites"].insert(position,favorite)
    _write_all(data)


def _update_item(favorite_id,key,value):
    data=_read_all()
    for favorite in data["favorites"]:
        if favorite["id"]==favorite_id:
            favorite["item"][key]=value
            _write_all(data)
            return
    raise KeyError("お気に入りが見つかりません")


def update_favorite_memo(favorite_id,memo_text):
    """お気に入りのメモを書き換える(元の記録のメモは変わらない)。"""
    _update_item(favorite_id,"memo",memo_text)


def update_favorite_playback_time(favorite_id,seconds):
    """お気に入りの再生時間を書き換える(元の記録の再生時間は変わらない)。"""
    _update_item(favorite_id,"playback_time",seconds)


def _signature(favorite):
    """同じお気に入りを二重に取り込まないための目印(出典と項)"""
    source=favorite["source"]
    return (source.get("record_id"),source.get("problem_number"),
            json.dumps(favorite["item"]["terms"]))


def import_favorites(favorites):
    """書き出したバックアップのお気に入りを取り込む。idか、出典と項が同じものは取り込まない。
    戻り値は(取り込んだ件数, すでにあった件数)。形の合わないものはValueErrorにする。"""
    data=_read_all()
    existing_ids={f["id"] for f in data["favorites"]}
    existing_signatures={_signature(f) for f in data["favorites"]}
    added=0
    skipped=0
    for favorite in favorites:
        try:
            if not (isinstance(favorite["id"],str) and isinstance(favorite["item"]["terms"],list)
                    and isinstance(favorite["config"],dict) and isinstance(favorite["source"],dict)):
                raise TypeError
            signature=_signature(favorite)
        except (KeyError,TypeError):
            raise ValueError("お気に入りの形式ではありません")
        if favorite["id"] in existing_ids or signature in existing_signatures:
            skipped+=1
            continue
        copied=copy.deepcopy(favorite)
        copied.setdefault("tags",[])
        copied.setdefault("created_at",datetime.now().isoformat(timespec="seconds"))
        data["favorites"].append(copied)
        existing_ids.add(copied["id"])
        existing_signatures.add(signature)
        added+=1
    if added:
        _write_all(data)
    return added,skipped
